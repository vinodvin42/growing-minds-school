import { admissionStorageIsPrivate, ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE } from "@/lib/admission-payment-server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isStorageConfigured } from "@/lib/storage/config";
import {
  generateApplicationReference,
  generateWaivedOrderId,
  inrToPaise,
  type AdmissionPaymentRecord,
} from "@/lib/admission-payment";
import {
  clientIp,
  getAdmissionFeeConfig,
  getAdmissionGate,
  getAdmissionTokenSecret,
  getRazorpayEnv,
  rateLimited,
  razorpayCreateOrder,
  setAdmissionPayCookie,
  writePaymentRecord,
} from "@/lib/admission-payment-server";

const STANDARDS = ["nursery", "lkg", "ukg", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th"] as const;

const orderSchema = z.object({
  parentName: z.string().trim().min(2).max(100),
  parentEmail: z.string().trim().email().max(150),
  parentPhone: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number"),
  applyingForStandard: z.enum(STANDARDS),
});

const NOT_CONFIGURED =
  "Online payment is not available right now. Please contact the school office to complete your admission application.";

/** Step 1: create a Razorpay order for the admission application fee (amount always from server config). */
export async function POST(request: Request) {
  if (!(await admissionStorageIsPrivate())) {
    return NextResponse.json({ success: false, message: ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE }, { status: 503 });
  }
  if (rateLimited(`adm-order:${clientIp(request)}`, 10, 10 * 60 * 1000)) {
    return NextResponse.json({ success: false, message: "Too many attempts. Please wait a few minutes." }, { status: 429 });
  }

  let input: z.infer<typeof orderSchema>;
  try {
    input = orderSchema.parse(await request.json());
  } catch {
    return NextResponse.json({ success: false, message: "Please fill all details correctly." }, { status: 400 });
  }

  if (!isStorageConfigured() || !getAdmissionTokenSecret()) {
    return NextResponse.json({ success: false, configured: false, message: NOT_CONFIGURED }, { status: 503 });
  }

  // Don't let a parent who already paid (but hasn't submitted) accidentally pay twice.
  const gate = await getAdmissionGate();
  if (gate.decision.allowed) {
    return NextResponse.json(
      { success: false, alreadyPaid: true, message: "Your fee is already paid. Please continue to the application form." },
      { status: 409 }
    );
  }

  const fee = await getAdmissionFeeConfig();
  const now = new Date();
  const reference = generateApplicationReference(now);
  const base = {
    reference,
    currency: "INR" as const,
    parentName: input.parentName,
    parentEmail: input.parentEmail.toLowerCase(),
    parentPhone: input.parentPhone,
    applyingForStandard: input.applyingForStandard,
    feeLabel: fee.label || undefined,
    createdAt: now.toISOString(),
  };

  try {
    if (!fee.enabled) {
      // Fee switched off by admin: still issue a signed one-time application session so uploads stay protected.
      const record: AdmissionPaymentRecord = {
        ...base,
        orderId: generateWaivedOrderId(),
        status: "paid",
        amountPaise: 0,
        paidAt: now.toISOString(),
        paidVia: "waived",
      };
      await writePaymentRecord(record);
      await setAdmissionPayCookie(record.orderId);
      return NextResponse.json({ success: true, waived: true, reference });
    }

    const env = getRazorpayEnv();
    if (!env) {
      return NextResponse.json({ success: false, configured: false, message: NOT_CONFIGURED }, { status: 503 });
    }

    const amountPaise = inrToPaise(fee.amountInr);
    const order = await razorpayCreateOrder(env, {
      amountPaise,
      receipt: reference,
      notes: {
        purpose: "admission_application_fee",
        reference,
        standard: input.applyingForStandard,
        parent_name: input.parentName.slice(0, 100),
      },
    });

    if (order.amount !== amountPaise) throw new Error("Razorpay order amount mismatch");

    const record: AdmissionPaymentRecord = { ...base, orderId: order.id, status: "created", amountPaise };
    await writePaymentRecord(record);
    // Cookie is issued now so a webhook/reconcile-confirmed payment unlocks the form even if the browser closes before /verify.
    await setAdmissionPayCookie(order.id);

    return NextResponse.json({
      success: true,
      keyId: env.keyId,
      orderId: order.id,
      amountPaise,
      currency: "INR",
      reference,
      prefill: { name: input.parentName, email: base.parentEmail, contact: input.parentPhone },
    });
  } catch (err) {
    console.error("Admission order error:", err);
    return NextResponse.json(
      { success: false, message: "Could not start the payment. Please try again in a moment." },
      { status: 502 }
    );
  }
}
