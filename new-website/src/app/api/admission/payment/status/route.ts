import { NextResponse } from "next/server";
import { isStorageConfigured } from "@/lib/storage/config";
import { decideGate, formatInrFromPaise } from "@/lib/admission-payment";
import {
  getAdmissionFeeConfig,
  getAdmissionGate,
  getAdmissionTokenSecret,
  getRazorpayEnv,
  reconcilePendingOrder,
} from "@/lib/admission-payment-server";

/** Tells the /admissions page which step to show. Reads only the httpOnly cookie — no client input. */
export async function GET() {
  const fee = await getAdmissionFeeConfig();
  const configured =
    isStorageConfigured() && Boolean(getAdmissionTokenSecret()) && (!fee.enabled || Boolean(getRazorpayEnv()));

  const gate = await getAdmissionGate();
  const { claims } = gate;
  let { decision, record } = gate;

  if (record && decision.state === "pending") {
    record = await reconcilePendingOrder(record);
    decision = decideGate(claims, record);
  }

  const showRecord = record && (decision.state === "paid" || decision.state === "used");

  return NextResponse.json(
    {
      success: true,
      configured,
      fee: { enabled: fee.enabled, amountInr: fee.amountInr, label: fee.label || "" },
      state: decision.state,
      ...(showRecord && record
        ? {
            reference: record.reference,
            paymentId: record.paymentId ?? null,
            amount: record.amountPaise > 0 ? formatInrFromPaise(record.amountPaise) : null,
            paidAt: record.paidAt ?? null,
            waived: record.paidVia === "waived",
            prefill: {
              parentName: record.parentName,
              parentEmail: record.parentEmail,
              parentPhone: record.parentPhone,
              applyingForStandard: record.applyingForStandard,
            },
          }
        : {}),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
