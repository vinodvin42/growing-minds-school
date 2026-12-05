import { NextResponse } from "next/server";
import { z } from "zod";
import {
  evaluateRazorpayPayment,
  formatInrFromPaise,
  isValidOrderId,
  isValidPaymentId,
  verifyCheckoutSignature,
} from "@/lib/admission-payment";
import {
  clientIp,
  getRazorpayEnv,
  markOrderPaid,
  paymentFetchMode,
  rateLimited,
  razorpayFetchPayment,
  readAdmissionPayClaims,
  readPaymentRecord,
  setAdmissionPayCookie,
} from "@/lib/admission-payment-server";

const verifySchema = z.object({
  razorpay_order_id: z.string().refine(isValidOrderId),
  razorpay_payment_id: z.string().refine(isValidPaymentId),
  razorpay_signature: z.string().regex(/^[0-9a-f]{64}$/i),
});

/** Step 1b: verify Razorpay Checkout's signature server-side and unlock the application form. */
export async function POST(request: Request) {
  if (rateLimited(`adm-verify:${clientIp(request)}`, 20, 10 * 60 * 1000)) {
    return NextResponse.json({ success: false, message: "Too many attempts." }, { status: 429 });
  }

  const env = getRazorpayEnv();
  if (!env) {
    return NextResponse.json({ success: false, message: "Online payment is not configured." }, { status: 503 });
  }

  let input: z.infer<typeof verifySchema>;
  try {
    input = verifySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ success: false, message: "Invalid payment response." }, { status: 400 });
  }

  const orderId = input.razorpay_order_id;
  const paymentId = input.razorpay_payment_id;

  if (!verifyCheckoutSignature({ orderId, paymentId, signature: input.razorpay_signature }, env.keySecret)) {
    console.warn(`Admission payment signature mismatch for ${orderId}`);
    return NextResponse.json({ success: false, message: "Payment could not be verified." }, { status: 400 });
  }

  const record = await readPaymentRecord(orderId);
  if (!record) {
    return NextResponse.json({ success: false, message: "Payment order not found." }, { status: 404 });
  }

  // The session cookie should belong to this order; if it doesn't (e.g. a second tab), the valid signature still
  // proves this browser completed this payment, so we re-issue the cookie for this order below.
  const claims = await readAdmissionPayClaims();
  if (claims && claims.orderId !== orderId) {
    console.info(`Admission verify: cookie order ${claims.orderId} replaced by ${orderId}`);
  }

  // Optional defence-in-depth lookup. See RAZORPAY_VERIFY_PAYMENT_FETCH in .env.example.
  const mode = paymentFetchMode();
  if (mode !== "off") {
    const payment = await razorpayFetchPayment(env, paymentId);
    if (payment) {
      const check = evaluateRazorpayPayment(payment, record);
      if (!check.ok) {
        console.warn(`Admission payment ${paymentId} rejected: ${check.reason}`);
        return NextResponse.json({ success: false, message: "Payment was not completed." }, { status: 402 });
      }
    } else if (mode === "required") {
      return NextResponse.json(
        { success: false, message: "Could not confirm the payment with Razorpay. Please refresh in a minute." },
        { status: 502 }
      );
    }
  }

  const updated = await markOrderPaid(orderId, paymentId, "verify");
  if (!updated) {
    return NextResponse.json({ success: false, message: "Payment order not found." }, { status: 404 });
  }
  await setAdmissionPayCookie(orderId);

  return NextResponse.json({
    success: true,
    state: updated.status === "used" ? "used" : "paid",
    reference: updated.reference,
    paymentId: updated.paymentId,
    amount: formatInrFromPaise(updated.amountPaise),
  });
}
