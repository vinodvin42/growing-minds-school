import { unstable_noStore as noStore } from "next/cache";
import { isStorageConfigured, storageErrorMessage } from "@/lib/storage/config";
import { readStorageJson, readStorageJsonMany, writeStorageJsonBatch } from "@/lib/storage/index";
import {
  STORAGE_CACHE_TTL_MS,
  ensurePortalManifest,
  getYearIndex,
  homeworkJsonPaths,
  homeworkJsonPathsForStudent,
  messageJsonPaths,
  PORTAL_MANIFEST_PATH,
  clearPortalManifestCache,
  uniqSorted,
  type PortalManifest,
} from "@/lib/portal-manifest";
import {
  academicYear,
  classHomeworkPath,
  classSlug,
  LEGACY_PORTAL_PATH,
  messagesPath,
  yearMonthFromDate,
} from "@/lib/portal-storage-paths";
import type { HomeworkItem, StudentPortalData, TeacherMessage } from "@/types/student-portal";
import type { StudentProfile } from "@/types/student";
import { matchesStudentAudience } from "@/types/student-portal";

type ItemsFile<T> = { items: T[] };

const ALL_CLASSES_SLUG = "all-classes";
const INDIVIDUAL_SLUG = "individual";

const emptyPortal = (): StudentPortalData => ({ homework: [], messages: [] });

let memoryPortal: StudentPortalData | null = null;
let memoryPortalAt = 0;

export function homeworkClassSlug(item: HomeworkItem): string {
  if (item.audience === "individual") return INDIVIDUAL_SLUG;
  if (item.audience === "all") return ALL_CLASSES_SLUG;
  const std = item.standard?.trim();
  if (!std || std === "All") return ALL_CLASSES_SLUG;
  return classSlug(std);
}

function partitionHomeworkByClass(items: HomeworkItem[]): Map<string, HomeworkItem[]> {
  const map = new Map<string, HomeworkItem[]>();
  for (const item of items) {
    const year = academicYear(item.createdAt);
    const slug = homeworkClassSlug(item);
    const key = `${year}/${slug}`;
    const bucket = map.get(key) ?? [];
    bucket.push(item);
    map.set(key, bucket);
  }
  return map;
}

function partitionByYearMonth<T extends { createdAt: string }>(items: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = yearMonthFromDate(item.createdAt);
    const bucket = map.get(key) ?? [];
    bucket.push(item);
    map.set(key, bucket);
  }
  return map;
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

async function loadLegacyPortal(): Promise<StudentPortalData | null> {
  const legacy = await readStorageJson<StudentPortalData>(LEGACY_PORTAL_PATH);
  if (!legacy) return null;
  return {
    homework: Array.isArray(legacy.homework) ? legacy.homework : [],
    messages: Array.isArray(legacy.messages) ? legacy.messages : [],
  };
}

async function readItemsFromPaths<T>(
  paths: string[],
  suffix: string
): Promise<T[]> {
  const items: T[] = [];
  const files = await readStorageJsonMany<ItemsFile<T> | { homework?: T[]; messages?: T[] }>(paths);

  for (const file of files) {
    if (!file) continue;
    if (Array.isArray((file as ItemsFile<T>).items)) {
      items.push(...(file as ItemsFile<T>).items);
    } else if (suffix === "homework.json" && Array.isArray((file as { homework?: T[] }).homework)) {
      items.push(...(file as { homework: T[] }).homework);
    } else if (suffix === "messages.json" && Array.isArray((file as { messages?: T[] }).messages)) {
      items.push(...(file as { messages: T[] }).messages);
    }
  }

  return items;
}

async function loadHomeworkItems(fresh?: boolean): Promise<HomeworkItem[]> {
  const manifest = await ensurePortalManifest({ fresh });
  const paths = homeworkJsonPaths(manifest);
  const fromFolders = dedupeById(await readItemsFromPaths<HomeworkItem>(paths, "homework.json"));
  if (fromFolders.length > 0) return fromFolders;
  const legacy = await loadLegacyPortal();
  return legacy?.homework ?? [];
}

async function loadHomeworkForStudent(student: StudentProfile): Promise<HomeworkItem[]> {
  if (!isStorageConfigured()) return [];

  const year = academicYear();
  const manifest = await ensurePortalManifest();
  const studentSlug = classSlug(student.standard);
  const paths = homeworkJsonPathsForStudent(manifest, year, studentSlug);

  const items: HomeworkItem[] = [];
  for (const file of await readStorageJsonMany<ItemsFile<HomeworkItem>>(paths)) {
    if (file?.items?.length) items.push(...file.items);
  }

  if (items.length > 0) {
    return dedupeById(items).filter((h) => matchesStudentAudience(h, student));
  }

  const all = await loadHomeworkItems();
  return all.filter((h) => matchesStudentAudience(h, student));
}

async function loadMessageItems(fresh?: boolean): Promise<TeacherMessage[]> {
  const manifest = await ensurePortalManifest({ fresh });
  const paths = messageJsonPaths(manifest);
  const fromFolders = await readItemsFromPaths<TeacherMessage>(paths, "messages.json");
  if (fromFolders.length > 0) return fromFolders;
  const legacy = await loadLegacyPortal();
  return legacy?.messages ?? [];
}

export async function getStudentPortalData(options?: { fresh?: boolean }): Promise<StudentPortalData> {
  noStore();

  if (!options?.fresh && memoryPortal && Date.now() - memoryPortalAt < STORAGE_CACHE_TTL_MS) {
    return memoryPortal;
  }

  if (!isStorageConfigured()) {
    return emptyPortal();
  }

  try {
    const [homework, messages] = await Promise.all([
      loadHomeworkItems(options?.fresh),
      loadMessageItems(options?.fresh),
    ]);
    const data: StudentPortalData = { homework, messages };
    memoryPortal = data;
    memoryPortalAt = Date.now();
    return data;
  } catch (error) {
    console.error("Failed to load student portal data:", error);
    return emptyPortal();
  }
}

export async function getStudentPortalDataForStudent(student: StudentProfile): Promise<StudentPortalData> {
  noStore();
  if (!isStorageConfigured()) return emptyPortal();

  const [homework, messages] = await Promise.all([
    loadHomeworkForStudent(student),
    loadMessageItems().then((all) => all.filter((m) => matchesStudentAudience(m, student))),
  ]);

  return { homework, messages };
}

type JsonFile = { relativePath: string; data: unknown };

/** Plan homework files per year/class; empties classes that no longer have items. */
function planHomeworkFiles(items: HomeworkItem[], manifest: PortalManifest): { files: JsonFile[]; manifest: PortalManifest } {
  const partitions = partitionHomeworkByClass(items);
  const years = new Set<string>(Object.keys(manifest.years));
  for (const key of partitions.keys()) years.add(key.split("/")[0]);
  if (years.size === 0) years.add(academicYear());

  const files: JsonFile[] = [];
  const nextYears = { ...manifest.years };

  for (const year of years) {
    const index = getYearIndex(manifest, year);
    const touched = new Set<string>();
    for (const [key, bucket] of partitions) {
      const [y, slug] = key.split("/");
      if (y !== year) continue;
      files.push({ relativePath: classHomeworkPath(y, slug), data: { items: bucket } });
      touched.add(slug);
    }
    for (const slug of index.homeworkClassSlugs) {
      if (!touched.has(slug)) files.push({ relativePath: classHomeworkPath(year, slug), data: { items: [] } });
    }
    nextYears[year] = { ...index, homeworkClassSlugs: uniqSorted([...touched]) };
  }

  return { files, manifest: { ...manifest, years: nextYears } };
}

/** Plan message files per year/month; empties months that no longer have items. */
function planMessageFiles(items: TeacherMessage[], manifest: PortalManifest): { files: JsonFile[]; manifest: PortalManifest } {
  const partitions = partitionByYearMonth(items);
  const years = new Set<string>(Object.keys(manifest.years));
  for (const yearMonth of partitions.keys()) years.add(yearMonth.split("/")[0]);
  if (years.size === 0) years.add(academicYear());

  const files: JsonFile[] = [];
  const nextYears = { ...manifest.years };

  for (const year of years) {
    const index = getYearIndex(manifest, year);
    const touched = new Set<string>();
    for (const [yearMonth, bucket] of partitions) {
      if (!yearMonth.startsWith(`${year}/`)) continue;
      files.push({ relativePath: messagesPath(yearMonth), data: { items: bucket } });
      touched.add(yearMonth);
    }
    for (const month of index.messageMonths) {
      if (!touched.has(month)) files.push({ relativePath: messagesPath(month), data: { items: [] } });
    }
    nextYears[year] = { ...index, messageMonths: uniqSorted([...touched]) };
  }

  return { files, manifest: { ...manifest, years: nextYears } };
}

/**
 * Save homework and/or messages. Everything (data files + manifest) goes out in
 * ONE commit, and only the parts that were actually edited are rewritten.
 */
export async function saveStudentPortalData(
  data: StudentPortalData,
  parts: { homework?: boolean; messages?: boolean } = { homework: true, messages: true }
): Promise<StudentPortalData> {
  if (!isStorageConfigured()) {
    throw new Error(storageErrorMessage());
  }

  const homework = Array.isArray(data.homework) ? data.homework : [];
  const messages = Array.isArray(data.messages) ? data.messages : [];

  let manifest = await ensurePortalManifest({ fresh: true });
  const files: JsonFile[] = [];
  const labels: string[] = [];

  if (parts.homework) {
    const plan = planHomeworkFiles(homework, manifest);
    files.push(...plan.files);
    manifest = plan.manifest;
    labels.push(`${homework.length} homework`);
  }
  if (parts.messages) {
    const plan = planMessageFiles(messages, manifest);
    files.push(...plan.files);
    manifest = plan.manifest;
    labels.push(`${messages.length} messages`);
  }

  files.push({ relativePath: PORTAL_MANIFEST_PATH, data: { ...manifest, version: 1, updatedAt: new Date().toISOString() } });
  await writeStorageJsonBatch(files, `Update student portal (${labels.join(", ")})`);
  clearPortalManifestCache();

  const saved = { homework, messages };
  memoryPortal = saved;
  memoryPortalAt = Date.now();
  return saved;
}

export function sortByNewest<T extends { createdAt: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export type { HomeworkItem, TeacherMessage, StudentPortalData };
