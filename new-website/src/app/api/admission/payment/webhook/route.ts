import { NextResponse } from "next/server";
import { evaluateRazorpayPayment, extractWebhookPayment, verifyWebhookSignature } from "@/lib/admission-payment";
import { getRazorpayEnv, markOrderPaid, readPaymentRecord } from "@/lib/admission-payment-server";

/**
 * Razorpay webhook (Dashboard → Webhooks → events: payment.captured, order.paid).
 * Marks the admission payment as paid when the browser closed before /verify. Idempotent.
 */
export async function POST(request: Request) {
  const env = getRazorpayEnv();
  if (!env?.webhookSecret) {
    return NextResponse.json({ ok: false, message: "Webhook not configured" }, { status: 503 });
  }

  const raw = await request.text();
  if (!verifyWebhookSignature(raw, request.headers.get("x-razorpay-signature"), env.webhookSecret)) {
    return NextResponse.json({ ok: false, message: "Invalid signature" }, { status: 400 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, message: "Invalid JSON" }, { status: 400 });
  }

  const payment = extractWebhookPayment(body);
  if (!payment) return NextResponse.json({ ok: true, ignored: true });

  const record = await readPaymentRecord(payment.orderId);
  // Not an admission order (or created elsewhere) — acknowledge so Razorpay stops retrying.
  if (!record) return NextResponse.json({ ok: true, ignored: true });

  const check = evaluateRazorpayPayment(
    { id: payment.paymentId, order_id: payment.orderId, amount: payment.amount, currency: payment.currency, status: payment.status },
    record
  );
  if (!check.ok) {
    console.warn(`Admission webhook ${payment.event} for ${payment.orderId} ignored: ${check.reason}`);
    return NextResponse.json({ ok: true, ignored: true });
  }

  try {
    const updated = await markOrderPaid(payment.orderId, payment.paymentId, "webhook");
    return NextResponse.json({ ok: true, status: updated?.status ?? null });
  } catch (err) {
    console.error("Admission webhook storage error:", err);
    // 500 → Razorpay retries later.
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
