import { NextResponse } from "next/server";
import { isAuthenticated } from "@/lib/auth";
import { listStoragePathnames, readStorageJson } from "@/lib/storage/index";
import { formatInrFromPaise, type AdmissionPaymentRecord } from "@/lib/admission-payment";

/** Read-only list of admission fee payments (and whether an application was submitted). */
export async function GET() {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  }

  try {
    const paths = (await listStoragePathnames("admissions/payments")).filter((p) => p.endsWith(".json"));
    const records = (
      await Promise.all(paths.map((p) => readStorageJson<AdmissionPaymentRecord>(p).catch(() => null)))
    ).filter((r): r is AdmissionPaymentRecord => Boolean(r?.orderId));

    records.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    return NextResponse.json(
      {
        success: true,
        items: records.map((r) => ({
          reference: r.reference,
          orderId: r.orderId,
          status: r.status,
          parentName: r.parentName,
          parentEmail: r.parentEmail,
          parentPhone: r.parentPhone,
          applyingForStandard: r.applyingForStandard,
          amount: r.amountPaise > 0 ? formatInrFromPaise(r.amountPaise) : "Waived",
          paymentId: r.paymentId ?? null,
          extraPaymentIds: r.extraPaymentIds ?? [],
          paidVia: r.paidVia ?? null,
          createdAt: r.createdAt,
          paidAt: r.paidAt ?? null,
          usedAt: r.usedAt ?? null,
        })),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("Admission payments list error:", err);
    return NextResponse.json({ success: false, message: "Could not load admission payments." }, { status: 500 });
  }
}
