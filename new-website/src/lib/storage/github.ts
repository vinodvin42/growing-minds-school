import {
  getGithubBranch,
  getGithubDataPrefix,
  getGithubRepo,
  getGithubToken,
  toGithubRepoPath,
} from "@/lib/storage/config";

type GithubContentFile = {
  type: "file";
  content?: string;
  encoding?: string;
  sha: string;
  path: string;
};

/**
 * Per-instance cache keyed by repo path. Entries are always revalidated with an
 * ETag (If-None-Match) request, so reads are fresh across serverless instances
 * while unchanged files cost a cheap 304 (which does not count against the
 * GitHub rate limit).
 */
type CachedFile = { text: string; sha: string; etag: string | null; writtenAt?: number };
const fileCache = new Map<string, CachedFile>();
/** Trust our own just-written copy briefly, in case GitHub reads lag behind a write. */
const OWN_WRITE_TRUST_MS = 10_000;
/** Paths recently seen as missing (404) — short TTL to avoid hammering. */
const missingCache = new Map<string, number>();
const MISSING_TTL_MS = 5_000;

class GithubHttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

function githubHeaders(): Record<string, string> {
  const token = getGithubToken();
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "growing-minds-school",
  };
}

function repoApiUrl(suffix: string): string {
  const repo = getGithubRepo();
  if (!repo) throw new Error("GITHUB_REPO is not set");
  return `https://api.github.com/repos/${repo.owner}/${repo.repo}${suffix}`;
}

function contentsUrl(repoPath: string, withRef = true): string {
  const encoded = repoPath.split("/").map(encodeURIComponent).join("/");
  return repoApiUrl(`/contents/${encoded}${withRef ? `?ref=${encodeURIComponent(getGithubBranch())}` : ""}`);
}

async function githubRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: { ...githubHeaders(), ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new GithubHttpError(res.status, `GitHub API ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

function decodeContent(content: string): string {
  return Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");
}

/** Fetch a file through the contents API, revalidating any cached copy. */
async function fetchFile(repoPath: string): Promise<CachedFile | null> {
  const cached = fileCache.get(repoPath);
  if (cached?.writtenAt && Date.now() - cached.writtenAt < OWN_WRITE_TRUST_MS) return cached;
  const missingAt = missingCache.get(repoPath);
  if (!cached && missingAt && Date.now() - missingAt < MISSING_TTL_MS) return null;

  const headers: Record<string, string> = { ...githubHeaders() };
  if (cached?.etag) headers["If-None-Match"] = cached.etag;

  const res = await fetch(contentsUrl(repoPath), { headers, cache: "no-store" });

  if (res.status === 304 && cached) return cached;
  if (res.status === 404) {
    fileCache.delete(repoPath);
    missingCache.set(repoPath, Date.now());
    return null;
  }
  if (!res.ok) {
    const body = await res.text();
    throw new GithubHttpError(res.status, `GitHub API ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as GithubContentFile;
  if (data.type !== "file") return null;

  let text: string;
  if (data.content) {
    text = decodeContent(data.content);
  } else {
    // Files over 1 MB come back without inline content — fetch the blob.
    const blob = await githubRequest<{ content: string }>(repoApiUrl(`/git/blobs/${data.sha}`));
    text = decodeContent(blob.content);
  }

  const entry: CachedFile = { text, sha: data.sha, etag: res.headers.get("etag") };
  fileCache.set(repoPath, entry);
  missingCache.delete(repoPath);
  return entry;
}

export async function readGithubText(relativePath: string): Promise<string | null> {
  const repoPath = toGithubRepoPath(relativePath);
  if (!repoPath) return null;

  try {
    const file = await fetchFile(repoPath);
    if (!file) return null;
    return file.text.trim() ? file.text : null;
  } catch (error) {
    console.error(`GitHub read failed (${repoPath}):`, error);
    // Serve the last good copy rather than nothing if GitHub hiccups.
    return fileCache.get(repoPath)?.text ?? null;
  }
}

export async function readGithubBytes(relativePath: string): Promise<Buffer | null> {
  const repoPath = toGithubRepoPath(relativePath);
  if (!repoPath) return null;

  try {
    const data = await githubRequest<GithubContentFile>(contentsUrl(repoPath));
    if (data.type !== "file") return null;
    if (data.content) return Buffer.from(data.content.replace(/\n/g, ""), "base64");
    const blob = await githubRequest<{ content: string }>(repoApiUrl(`/git/blobs/${data.sha}`));
    return Buffer.from(blob.content.replace(/\n/g, ""), "base64");
  } catch (error) {
    if (error instanceof GithubHttpError && error.status === 404) return null;
    console.error(`GitHub read bytes failed (${repoPath}):`, error);
    return null;
  }
}

async function currentSha(repoPath: string): Promise<string | undefined> {
  try {
    const data = await githubRequest<GithubContentFile>(contentsUrl(repoPath));
    return data.sha;
  } catch {
    return undefined;
  }
}

/** Single-file write via the contents API; retries once with a fresh SHA on conflict. */
async function putContents(repoPath: string, base64: string, message: string): Promise<string> {
  let sha = fileCache.get(repoPath)?.sha ?? (await currentSha(repoPath));

  for (let attempt = 0; attempt < 3; attempt++) {
    const body: Record<string, string> = { message, content: base64, branch: getGithubBranch() };
    if (sha) body.sha = sha;
    try {
      const result = await githubRequest<{ content: { sha: string } }>(contentsUrl(repoPath, false), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return result.content.sha;
    } catch (error) {
      const retryable = error instanceof GithubHttpError && (error.status === 409 || error.status === 422);
      if (!retryable || attempt === 2) throw error;
      sha = await currentSha(repoPath);
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  throw new Error("unreachable");
}

export async function writeGithubText(relativePath: string, text: string): Promise<void> {
  const repoPath = toGithubRepoPath(relativePath);
  if (!repoPath) throw new Error("Invalid storage path");

  const sha = await putContents(repoPath, Buffer.from(text, "utf8").toString("base64"), `Update ${relativePath}`);
  fileCache.set(repoPath, { text, sha, etag: null, writtenAt: Date.now() });
  missingCache.delete(repoPath);
}

export async function writeGithubBinary(relativePath: string, data: Buffer): Promise<void> {
  const repoPath = toGithubRepoPath(relativePath);
  if (!repoPath) throw new Error("Invalid storage path");

  await putContents(repoPath, data.toString("base64"), `Upload ${relativePath}`);
  fileCache.delete(repoPath);
  missingCache.delete(repoPath);
}

export async function listGithubPathnames(prefix: string): Promise<string[]> {
  const repo = getGithubRepo();
  if (!repo) return [];

  const dataPrefix = getGithubDataPrefix();
  const listPrefix = prefix.replace(/^\/+|\/+$/g, "");
  const fullPrefix = listPrefix ? `${dataPrefix}/${listPrefix}`.replace(/\/+/g, "/") : dataPrefix;

  try {
    const headSha = await getBranchHeadCommitSha();
    const tree = await githubRequest<{ tree: Array<{ path: string; type: string }> }>(
      repoApiUrl(`/git/trees/${headSha}?recursive=1`)
    );

    const stripPrefix = `${dataPrefix}/`;
    return tree.tree
      .filter((item) => item.type === "blob" && (item.path === fullPrefix || item.path.startsWith(`${fullPrefix}/`)))
      .map((item) => item.path.slice(stripPrefix.length))
      .filter(Boolean);
  } catch (error) {
    console.error("GitHub list failed:", error);
    return [];
  }
}

export function clearGithubCache(): void {
  fileCache.clear();
  missingCache.clear();
}

export type GithubBatchFile = {
  relativePath: string;
  text: string;
};

async function getBranchHeadCommitSha(): Promise<string> {
  const ref = await githubRequest<{ object: { sha: string } }>(
    repoApiUrl(`/git/ref/heads/${encodeURIComponent(getGithubBranch())}`)
  );
  return ref.object.sha;
}

/**
 * Write many files in ONE Git commit. Blobs are created in parallel and the
 * branch is fast-forwarded; on a race with another save we rebase onto the new
 * head and retry.
 */
export async function writeGithubBatch(files: GithubBatchFile[], commitMessage: string): Promise<void> {
  if (files.length === 0) return;

  const prepared = files.map((file) => {
    const repoPath = toGithubRepoPath(file.relativePath);
    if (!repoPath) throw new Error(`Invalid storage path: ${file.relativePath}`);
    return { repoPath, text: file.text };
  });

  // Blobs don't depend on the parent commit — create them once, up front.
  const blobs = await Promise.all(
    prepared.map((file) =>
      githubRequest<{ sha: string }>(repoApiUrl("/git/blobs"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: file.text, encoding: "utf-8" }),
      })
    )
  );
  const treeItems = prepared.map((file, i) => ({
    path: file.repoPath,
    mode: "100644" as const,
    type: "blob" as const,
    sha: blobs[i].sha,
  }));

  const branch = getGithubBranch();
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const parentSha = await getBranchHeadCommitSha();
      const parentCommit = await githubRequest<{ tree: { sha: string } }>(repoApiUrl(`/git/commits/${parentSha}`));

      const tree = await githubRequest<{ sha: string }>(repoApiUrl("/git/trees"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: treeItems }),
      });

      const commit = await githubRequest<{ sha: string }>(repoApiUrl("/git/commits"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: commitMessage, tree: tree.sha, parents: [parentSha] }),
      });

      await githubRequest(repoApiUrl(`/git/refs/heads/${encodeURIComponent(branch)}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha: commit.sha, force: false }),
      });

      prepared.forEach((file, i) => {
        fileCache.set(file.repoPath, { text: file.text, sha: blobs[i].sha, etag: null, writtenAt: Date.now() });
        missingCache.delete(file.repoPath);
      });
      return;
    } catch (error) {
      const retryable =
        error instanceof GithubHttpError && (error.status === 409 || error.status === 422);
      if (!retryable || attempt === maxAttempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
}

let privacyCache: { value: boolean; at: number } | null = null;
const PRIVACY_TTL_MS = 10 * 60_000;

/** True only when GitHub confirms the storage repo is private. Fails closed. */
export async function isGithubRepoPrivate(): Promise<boolean> {
  if (privacyCache && Date.now() - privacyCache.at < PRIVACY_TTL_MS) return privacyCache.value;
  try {
    const repo = await githubRequest<{ private: boolean }>(repoApiUrl(""));
    privacyCache = { value: repo.private === true, at: Date.now() };
    return privacyCache.value;
  } catch (error) {
    console.error("Could not confirm storage repo visibility:", error);
    return false;
  }
}
