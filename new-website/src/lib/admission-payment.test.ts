import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  ADMISSION_FEE_DEFAULTS,
  applyPaidTransition,
  applyUsedTransition,
  decideGate,
  evaluateRazorpayPayment,
  extractWebhookPayment,
  formatInrFromPaise,
  generateApplicationReference,
  inrToPaise,
  isValidOrderId,
  isValidPaymentId,
  normalizeFeeConfig,
  signPaymentToken,
  verifyCheckoutSignature,
  verifyPaymentToken,
  verifyWebhookSignature,
  type AdmissionPaymentRecord,
} from "./admission-payment";

const SECRET = "test_key_secret_123";

function hmac(payload: string, secret = SECRET) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function record(overrides: Partial<AdmissionPaymentRecord> = {}): AdmissionPaymentRecord {
  return {
    orderId: "order_ABC123",
    reference: "GMS-ADM-2026-ABCD2345",
    status: "created",
    amountPaise: 50000,
    currency: "INR",
    parentName: "Asha Patil",
    parentEmail: "asha@example.com",
    parentPhone: "9876543210",
    applyingForStandard: "1st",
    createdAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

// ---------- amount conversion ----------

test("inrToPaise converts whole and fractional rupees exactly", () => {
  assert.equal(inrToPaise(500), 50000);
  assert.equal(inrToPaise(1), 100);
  assert.equal(inrToPaise(499.99), 49999);
  assert.equal(inrToPaise(100.1 + 0.2), 10030); // floating point noise is rounded away
});

test("inrToPaise rejects invalid amounts", () => {
  assert.throws(() => inrToPaise(0));
  assert.throws(() => inrToPaise(-5));
  assert.throws(() => inrToPaise(Number.NaN));
  assert.throws(() => inrToPaise(Number.POSITIVE_INFINITY));
  assert.throws(() => inrToPaise(0.5)); // Razorpay minimum is ₹1
  assert.throws(() => inrToPaise(10_000_000)); // absurd application fee
});

test("formatInrFromPaise renders rupees", () => {
  assert.equal(formatInrFromPaise(50000), "₹500");
  assert.equal(formatInrFromPaise(49999), "₹499.99");
  assert.equal(formatInrFromPaise(150000), "₹1,500");
});

test("normalizeFeeConfig applies defaults and clamps bad values", () => {
  assert.deepEqual(normalizeFeeConfig(undefined), ADMISSION_FEE_DEFAULTS);
  assert.equal(normalizeFeeConfig({ amountInr: -10 }).amountInr, ADMISSION_FEE_DEFAULTS.amountInr);
  assert.equal(normalizeFeeConfig({ amountInr: "750" as unknown as number }).amountInr, 750);
  assert.equal(normalizeFeeConfig({ enabled: false }).enabled, false);
  assert.equal(normalizeFeeConfig({ label: "  2027-28  " }).label, "2027-28");
  assert.equal(normalizeFeeConfig({ amountInr: 499.999 }).amountInr, 500);
});

// ---------- ids ----------

test("order/payment id validation blocks path traversal and junk", () => {
  assert.ok(isValidOrderId("order_ABC123xyz"));
  assert.ok(!isValidOrderId("order_../../etc"));
  assert.ok(!isValidOrderId("pay_ABC123"));
  assert.ok(!isValidOrderId(""));
  assert.ok(isValidPaymentId("pay_ABC123xyz"));
  assert.ok(!isValidPaymentId("pay_ABC/../x"));
});

test("generateApplicationReference has year prefix and unambiguous random part", () => {
  const ref = generateApplicationReference(new Date("2026-12-05T00:00:00Z"));
  assert.match(ref, /^GMS-ADM-2026-[A-HJ-NP-Z2-9]{8}$/);
  assert.notEqual(ref, generateApplicationReference(new Date("2026-12-05T00:00:00Z")));
});

// ---------- signatures ----------

test("verifyCheckoutSignature accepts Razorpay's order|payment HMAC", () => {
  const sig = hmac("order_ABC123|pay_XYZ789");
  assert.equal(
    verifyCheckoutSignature({ orderId: "order_ABC123", paymentId: "pay_XYZ789", signature: sig }, SECRET),
    true
  );
});

test("verifyCheckoutSignature rejects tampering, wrong secret and malformed input", () => {
  const sig = hmac("order_ABC123|pay_XYZ789");
  const v = (orderId: string, paymentId: string, signature: string, secret = SECRET) =>
    verifyCheckoutSignature({ orderId, paymentId, signature }, secret);
  assert.equal(v("order_OTHER1", "pay_XYZ789", sig), false);
  assert.equal(v("order_ABC123", "pay_OTHER1", sig), false);
  assert.equal(v("order_ABC123", "pay_XYZ789", sig, "wrong"), false);
  assert.equal(v("order_ABC123", "pay_XYZ789", sig.slice(0, 10)), false);
  assert.equal(v("order_ABC123", "pay_XYZ789", "zz" + sig.slice(2)), false);
  assert.equal(v("order_ABC123", "pay_XYZ789", ""), false);
  assert.equal(v("order_ABC123", "pay_XYZ789", sig, ""), false);
});

test("verifyWebhookSignature checks HMAC of the raw body", () => {
  const body = JSON.stringify({ event: "payment.captured" });
  assert.equal(verifyWebhookSignature(body, hmac(body, "whsec"), "whsec"), true);
  assert.equal(verifyWebhookSignature(body + " ", hmac(body, "whsec"), "whsec"), false);
  assert.equal(verifyWebhookSignature(body, null, "whsec"), false);
  assert.equal(verifyWebhookSignature(body, hmac(body, "whsec"), ""), false);
});

// ---------- tokens ----------

test("payment token round-trips and rejects wrong secret / expiry", async () => {
  const token = await signPaymentToken({ orderId: "order_ABC123" }, SECRET, 60);
  assert.deepEqual(await verifyPaymentToken(token, SECRET), { orderId: "order_ABC123" });
  assert.equal(await verifyPaymentToken(token, "other-secret"), null);
  assert.equal(await verifyPaymentToken("not-a-jwt", SECRET), null);
  assert.equal(await verifyPaymentToken("", SECRET), null);
  const expired = await signPaymentToken({ orderId: "order_ABC123" }, SECRET, -10);
  assert.equal(await verifyPaymentToken(expired, SECRET), null);
});

// ---------- state transitions ----------

test("applyPaidTransition marks created record paid", () => {
  const now = new Date("2026-12-01T10:05:00Z");
  const r = applyPaidTransition(record(), { paymentId: "pay_P1AAAAAA", via: "verify", now });
  assert.equal(r.changed, true);
  assert.equal(r.record.status, "paid");
  assert.equal(r.record.paymentId, "pay_P1AAAAAA");
  assert.equal(r.record.paidVia, "verify");
  assert.equal(r.record.paidAt, now.toISOString());
});

test("applyPaidTransition is idempotent for paid and used records", () => {
  const paid = record({ status: "paid", paymentId: "pay_P1AAAAAA", paidAt: "x", paidVia: "webhook" });
  const again = applyPaidTransition(paid, { paymentId: "pay_P1AAAAAA", via: "verify", now: new Date() });
  assert.equal(again.changed, false);
  assert.equal(again.record, paid);

  const used = record({ status: "used", paymentId: "pay_P1AAAAAA" });
  const usedAgain = applyPaidTransition(used, { paymentId: "pay_P1AAAAAA", via: "webhook", now: new Date() });
  assert.equal(usedAgain.changed, false);
  assert.equal(usedAgain.record.status, "used");
});

test("applyPaidTransition records a second distinct payment for the same order without overwriting", () => {
  const paid = record({ status: "paid", paymentId: "pay_P1AAAAAA" });
  const r = applyPaidTransition(paid, { paymentId: "pay_P2BBBBBB", via: "webhook", now: new Date() });
  assert.equal(r.record.paymentId, "pay_P1AAAAAA");
  assert.deepEqual(r.record.extraPaymentIds, ["pay_P2BBBBBB"]);
  assert.equal(r.changed, true);
  // and that is idempotent too
  assert.equal(applyPaidTransition(r.record, { paymentId: "pay_P2BBBBBB", via: "webhook", now: new Date() }).changed, false);
});

test("applyUsedTransition only works on paid records", () => {
  const now = new Date("2026-12-02T00:00:00Z");
  const used = applyUsedTransition(record({ status: "paid", paymentId: "pay_P1AAAAAA" }), "GMS-ADM-2026-ABCD2345", now);
  assert.equal(used.status, "used");
  assert.equal(used.usedAt, now.toISOString());
  assert.throws(() => applyUsedTransition(record(), "x", now));
  assert.throws(() => applyUsedTransition(used, "x", now));
});

// ---------- gate ----------

test("decideGate: no token / no record → payment required (402)", () => {
  assert.deepEqual(decideGate(null, null), { allowed: false, state: "none", httpStatus: 402 });
  assert.deepEqual(decideGate({ orderId: "order_A" }, null), { allowed: false, state: "none", httpStatus: 402 });
});

test("decideGate: token for another order is rejected", () => {
  const g = decideGate({ orderId: "order_OTHER" }, record({ status: "paid", paymentId: "pay_P1AAAAAA" }));
  assert.equal(g.allowed, false);
  assert.equal(g.httpStatus, 403);
});

test("decideGate: pending order → 402 pending; paid → allowed; used → 409", () => {
  const claims = { orderId: "order_ABC123" };
  assert.deepEqual(decideGate(claims, record()), { allowed: false, state: "pending", httpStatus: 402 });
  assert.deepEqual(decideGate(claims, record({ status: "paid", paymentId: "pay_P1AAAAAA" })), {
    allowed: true,
    state: "paid",
    httpStatus: 200,
  });
  assert.deepEqual(decideGate(claims, record({ status: "used", paymentId: "pay_P1AAAAAA" })), {
    allowed: false,
    state: "used",
    httpStatus: 409,
  });
});

test("decideGate: paid without payment id (corrupt) is not allowed; waived is allowed", () => {
  assert.equal(decideGate({ orderId: "order_ABC123" }, record({ status: "paid" })).allowed, false);
  assert.equal(
    decideGate({ orderId: "order_ABC123" }, record({ status: "paid", paidVia: "waived", amountPaise: 0 })).allowed,
    true
  );
});

// ---------- Razorpay API payment check ----------

test("evaluateRazorpayPayment enforces status, order and amount", () => {
  const rec = record();
  const ok = { id: "pay_P1AAAAAA", order_id: "order_ABC123", amount: 50000, currency: "INR", status: "captured" };
  assert.deepEqual(evaluateRazorpayPayment(ok, rec), { ok: true });
  assert.equal(evaluateRazorpayPayment({ ...ok, status: "authorized" }, rec).ok, true);
  assert.equal(evaluateRazorpayPayment({ ...ok, status: "failed" }, rec).ok, false);
  assert.equal(evaluateRazorpayPayment({ ...ok, amount: 100 }, rec).ok, false);
  assert.equal(evaluateRazorpayPayment({ ...ok, order_id: "order_X" }, rec).ok, false);
  assert.equal(evaluateRazorpayPayment({ ...ok, currency: "USD" }, rec).ok, false);
});

// ---------- webhook payload ----------

test("extractWebhookPayment handles payment.captured and order.paid", () => {
  const captured = {
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_P1AAAAAA", order_id: "order_ABC123", amount: 50000, currency: "INR", status: "captured" } } },
  };
  assert.deepEqual(extractWebhookPayment(captured), {
    event: "payment.captured",
    orderId: "order_ABC123",
    paymentId: "pay_P1AAAAAA",
    amount: 50000,
    currency: "INR",
    status: "captured",
  });

  const orderPaid = {
    event: "order.paid",
    payload: {
      order: { entity: { id: "order_ABC123", amount_paid: 50000 } },
      payment: { entity: { id: "pay_P1AAAAAA", order_id: "order_ABC123", amount: 50000, currency: "INR", status: "captured" } },
    },
  };
  assert.equal(extractWebhookPayment(orderPaid)?.paymentId, "pay_P1AAAAAA");
});

test("extractWebhookPayment ignores other events and malformed payloads", () => {
  assert.equal(extractWebhookPayment({ event: "payment.failed", payload: {} }), null);
  assert.equal(extractWebhookPayment({ event: "payment.captured" }), null);
  assert.equal(extractWebhookPayment(null), null);
  assert.equal(
    extractWebhookPayment({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_P1AAAAAA", order_id: "../../x", amount: 1 } } },
    }),
    null
  );
});
