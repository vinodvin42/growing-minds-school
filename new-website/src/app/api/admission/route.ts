import { admissionStorageIsPrivate, ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE } from "@/lib/admission-payment-server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { sendAdminEmail, sendAcknowledgmentEmail } from "@/lib/email";
import {
  admissionAcknowledgment,
  admissionAdminNotification,
  type AdmissionPaymentEmailData,
} from "@/lib/email-templates";
import { writeStorageJsonBatch } from "@/lib/storage/index";
import {
  applicationRecordPath,
  applyUsedTransition,
  decideGate,
  formatInrFromPaise,
  paymentRecordPath,
} from "@/lib/admission-payment";
import {
  clearAdmissionPayCookie,
  getAdmissionGate,
  readPaymentRecord,
  withOrderLock,
} from "@/lib/admission-payment-server";

const admissionSchema = z.object({
  studentName: z.string().trim().min(1).max(120),
  dateOfBirth: z.string().min(1).max(20),
  gender: z.string().min(1).max(20),
  applyingForStandard: z.string().min(1).max(20),
  parentEmail: z.string().trim().email().max(150),
  fatherName: z.string().trim().min(1).max(120),
  motherName: z.string().trim().min(1).max(120),
  fatherContact: z.string().trim().min(10).max(15),
  motherContact: z.string().trim().min(10).max(15),
  currentAddress: z.string().trim().min(1).max(500),
  permanentAddress: z.string().trim().min(1).max(500),
  siblingName: z.string().max(120).optional(),
  siblingSchool: z.string().max(150).optional(),
  siblingStandard: z.string().max(40).optional(),
  files: z.record(z.string(), z.string().max(500)),
});

const REQUIRED_FILES = [
  "birthCertificate", "studentPhoto", "studentAadhaar",
  "fatherAadhaar", "fatherPhoto", "motherAadhaar",
  "motherPhoto", "electricityBill",
];

const STANDARD_LABELS: Record<string, string> = {
  nursery: "Nursery", lkg: "LKG", ukg: "UKG",
  "1st": "1st Standard", "2nd": "2nd Standard", "3rd": "3rd Standard",
  "4th": "4th Standard", "5th": "5th Standard", "6th": "6th Standard",
  "7th": "7th Standard", "8th": "8th Standard",
};

export async function POST(request: Request) {
  if (!(await admissionStorageIsPrivate())) {
    return NextResponse.json({ success: false, message: ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE }, { status: 503 });
  }
  try {
    // Gate: only a paid (or fee-waived), not-yet-used admission session may submit.
    const gate = await getAdmissionGate();
    if (!gate.decision.allowed || !gate.record || !gate.claims) {
      return NextResponse.json(
        {
          success: false,
          state: gate.decision.state,
          message:
            gate.decision.state === "used"
              ? "An application has already been submitted for this payment."
              : "Please pay the application fee before submitting the form.",
        },
        { status: gate.decision.httpStatus }
      );
    }

    const body = await request.json();
    const data = admissionSchema.parse(body);
    const reference = gate.record.reference;

    for (const field of REQUIRED_FILES) {
      if (!data.files[field]) {
        return NextResponse.json({ success: false, message: `File ${field} is required` }, { status: 400 });
      }
    }

    const needsTC = ["2nd", "3rd", "4th", "5th", "6th", "7th", "8th"].includes(data.applyingForStandard);
    if (needsTC && !data.files.previousTC) {
      return NextResponse.json(
        { success: false, message: "Previous School TC/LC is required for 2nd-8th Standard" },
        { status: 400 }
      );
    }

    // Documents must be ones uploaded under this paid application (or dev placeholders when storage is off).
    for (const url of Object.values(data.files)) {
      if (!url.includes(`admissions/uploads/${reference}/`) && !url.startsWith("[dev:")) {
        return NextResponse.json({ success: false, message: "Please re-upload your documents." }, { status: 400 });
      }
    }

    const standardLabel = STANDARD_LABELS[data.applyingForStandard] || data.applyingForStandard;
    const orderId = gate.claims.orderId;

    // Mark the payment used + store the application atomically (one commit on GitHub storage).
    const result = await withOrderLock(orderId, async () => {
      const fresh = await readPaymentRecord(orderId);
      const decision = decideGate(gate.claims, fresh);
      if (!decision.allowed || !fresh) return { ok: false as const, decision };
      const now = new Date();
      const used = applyUsedTransition(fresh, reference, now);
      const application = {
        reference,
        submittedAt: now.toISOString(),
        payment: {
          orderId: fresh.orderId,
          paymentId: fresh.paymentId ?? null,
          amountPaise: fresh.amountPaise,
          paidVia: fresh.paidVia ?? null,
          paidAt: fresh.paidAt ?? null,
        },
        feeContact: {
          parentName: fresh.parentName,
          parentEmail: fresh.parentEmail,
          parentPhone: fresh.parentPhone,
          applyingForStandard: fresh.applyingForStandard,
        },
        ...data,
        standardLabel,
      };
      await writeStorageJsonBatch(
        [
          { relativePath: applicationRecordPath(reference), data: application },
          { relativePath: paymentRecordPath(orderId), data: used },
        ],
        `Admission application ${reference}`
      );
      return { ok: true as const, record: used };
    });

    if (!result.ok) {
      return NextResponse.json(
        { success: false, state: result.decision.state, message: "An application has already been submitted for this payment." },
        { status: result.decision.httpStatus }
      );
    }

    await clearAdmissionPayCookie();

    const rec = result.record;
    const payment: AdmissionPaymentEmailData = {
      reference,
      amount: rec.amountPaise > 0 ? formatInrFromPaise(rec.amountPaise) : null,
      paymentId: rec.paymentId ?? null,
      orderId: rec.orderId,
      paidAt: rec.paidAt,
    };

    // The application is already saved; email failures must not make the parent resubmit (payment is now used).
    const adminResult = await sendAdminEmail({
      subject: `New Admission Application — ${data.studentName} (${standardLabel}) · ${reference}`,
      html: admissionAdminNotification({
        studentName: data.studentName,
        dateOfBirth: data.dateOfBirth,
        gender: data.gender,
        standardLabel,
        parentEmail: data.parentEmail,
        fatherName: data.fatherName,
        motherName: data.motherName,
        fatherContact: data.fatherContact,
        motherContact: data.motherContact,
        currentAddress: data.currentAddress,
        permanentAddress: data.permanentAddress,
        siblingName: data.siblingName,
        siblingSchool: data.siblingSchool,
        siblingStandard: data.siblingStandard,
        files: data.files,
        payment,
      }),
      replyTo: data.parentEmail,
    });
    if (!adminResult.success) {
      console.error(`Admission ${reference}: admin email failed:`, adminResult.message);
    }

    const ackResult = await sendAcknowledgmentEmail({
      to: data.parentEmail,
      subject: `Admission Application Received (${reference}) — Growing Minds English School`,
      html: admissionAcknowledgment(data.studentName, standardLabel, data.fatherName, payment),
      replyTo: process.env.GMAIL_USER || process.env.ADMIN_EMAIL,
    });
    if (!ackResult.success) {
      console.warn("Admission acknowledgment failed:", ackResult.message);
    }

    return NextResponse.json({
      success: true,
      reference,
      paymentId: payment.paymentId,
      amount: payment.amount,
      emailSent: ackResult.success,
      message: ackResult.success
        ? "Application submitted successfully! A confirmation email has been sent to your email address."
        : "Application submitted successfully! Please note your application reference number.",
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ success: false, message: "Please fill all required fields correctly." }, { status: 400 });
    }
    console.error("Admission error:", err);
    return NextResponse.json(
      { success: false, message: "Failed to process application. Please try again." },
      { status: 500 }
    );
  }
}
