import { admissionStorageIsPrivate, ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE } from "@/lib/admission-payment-server";
import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { isStorageConfigured } from "@/lib/storage/config";
import { writeStorageBinary } from "@/lib/storage/index";
import { ADMISSION_FILE_FIELDS } from "@/lib/admission-payment";
import { clientIp, getAdmissionGate, rateLimited } from "@/lib/admission-payment-server";

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const ALLOWED_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
};

/**
 * Admission document upload — one file at a time (Vercel body size limit).
 * Only allowed for a browser holding a paid (or fee-waived), not-yet-used admission session cookie.
 */
export async function POST(request: Request) {
  if (!(await admissionStorageIsPrivate())) {
    return NextResponse.json({ success: false, message: ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE }, { status: 503 });
  }
  try {
    const { decision, record } = await getAdmissionGate();
    if (!decision.allowed || !record) {
      return NextResponse.json(
        {
          success: false,
          state: decision.state,
          message:
            decision.state === "used"
              ? "This application has already been submitted."
              : "Please pay the application fee before uploading documents.",
        },
        { status: decision.httpStatus }
      );
    }

    if (rateLimited(`adm-upload:${record.orderId}`, 40, 60 * 60 * 1000)) {
      return NextResponse.json({ success: false, message: "Too many uploads. Please try again later." }, { status: 429 });
    }
    if (rateLimited(`adm-upload-ip:${clientIp(request)}`, 80, 60 * 60 * 1000)) {
      return NextResponse.json({ success: false, message: "Too many uploads. Please try again later." }, { status: 429 });
    }

    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    const field = formData.get("field") as string | null;

    if (!file || file.size === 0) {
      return NextResponse.json({ success: false, message: "No file provided" }, { status: 400 });
    }

    if (!field || !(ADMISSION_FILE_FIELDS as readonly string[]).includes(field)) {
      return NextResponse.json({ success: false, message: "Unknown document field" }, { status: 400 });
    }

    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json({ success: false, message: "File exceeds 5MB limit" }, { status: 400 });
    }

    const ext = ALLOWED_TYPES[file.type];
    if (!ext) {
      return NextResponse.json({ success: false, message: "Only PDF, JPG, and PNG files are allowed" }, { status: 400 });
    }

    if (!isStorageConfigured()) {
      return NextResponse.json({ success: true, url: `[dev:${field}:${file.name}]`, dev: true });
    }

    // Unguessable per-file name: these links are emailed to the admin and served without a login.
    const pathname = `admissions/uploads/${record.reference}/${field}-${randomBytes(8).toString("hex")}.${ext}`;
    const buffer = Buffer.from(await file.arrayBuffer());
    const url = await writeStorageBinary(pathname, buffer, file.type);

    return NextResponse.json({ success: true, url });
  } catch (err) {
    console.error("Admission upload error:", err);
    return NextResponse.json({ success: false, message: "Upload failed" }, { status: 500 });
  }
}
