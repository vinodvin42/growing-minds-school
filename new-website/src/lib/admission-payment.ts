/**
 * Pure logic for the paid admission application flow (Razorpay).
 * No Next.js imports here so it can be unit-tested with `npx tsx --test`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

export type AdmissionFeeConfig = {
  enabled: boolean;
  amountInr: number;
  /** Optional label, e.g. "Academic Year 2026–27" */
  label?: string;
};

/** Placeholder default — the school sets the real amount in Admin → Admissions. */
export const ADMISSION_FEE_DEFAULTS: AdmissionFeeConfig = {
  enabled: true,
  amountInr: 500,
  label: "",
};

export const MIN_FEE_INR = 1;
export const MAX_FEE_INR = 100_000;

export type AdmissionPaymentStatus = "created" | "paid" | "used";

export type AdmissionPaymentRecord = {
  orderId: string;
  reference: string;
  status: AdmissionPaymentStatus;
  amountPaise: number;
  currency: "INR";
  parentName: string;
  parentEmail: string;
  parentPhone: string;
  applyingForStandard: string;
  feeLabel?: string;
  createdAt: string;
  paymentId?: string;
  paidAt?: string;
  /** verify = browser callback, webhook = Razorpay server event, reconcile = status poll, waived = fee disabled */
  paidVia?: "verify" | "webhook" | "reconcile" | "waived";
  /** Any further successful payments on the same order (should not happen; kept for refunds). */
  extraPaymentIds?: string[];
  usedAt?: string;
  applicationRef?: string;
};

export const ADMISSION_FILE_FIELDS = [
  "birthCertificate",
  "studentPhoto",
  "studentAadhaar",
  "fatherAadhaar",
  "fatherPhoto",
  "motherAadhaar",
  "motherPhoto",
  "electricityBill",
  "previousTC",
] as const;

// ---------- money ----------

export function inrToPaise(amountInr: number): number {
  if (typeof amountInr !== "number" || !Number.isFinite(amountInr)) {
    throw new Error("Invalid fee amount");
  }
  const paise = Math.round(amountInr * 100);
  if (paise < MIN_FEE_INR * 100 || paise > MAX_FEE_INR * 100) {
    throw new Error(`Fee must be between ₹${MIN_FEE_INR} and ₹${MAX_FEE_INR}`);
  }
  return paise;
}

export function formatInrFromPaise(paise: number): string {
  const rupees = paise / 100;
  const hasFraction = paise % 100 !== 0;
  return `₹${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

export function normalizeFeeConfig(input: Partial<AdmissionFeeConfig> | null | undefined): AdmissionFeeConfig {
  const raw = input ?? {};
  const amount = Number(raw.amountInr);
  const valid = Number.isFinite(amount) && amount >= MIN_FEE_INR && amount <= MAX_FEE_INR;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : ADMISSION_FEE_DEFAULTS.enabled,
    amountInr: valid ? Math.round(amount * 100) / 100 : ADMISSION_FEE_DEFAULTS.amountInr,
    label: typeof raw.label === "string" ? raw.label.trim().slice(0, 80) : ADMISSION_FEE_DEFAULTS.label,
  };
}

// ---------- ids ----------

const ORDER_ID_RE = /^order_[A-Za-z0-9]{6,40}$/;
const PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{6,40}$/;
/** Locally generated ids for fee-waived applications */
const WAIVED_ID_RE = /^waived_[A-Za-z0-9]{6,40}$/;

export function isValidOrderId(id: unknown): id is string {
  return typeof id === "string" && (ORDER_ID_RE.test(id) || WAIVED_ID_RE.test(id));
}

export function isValidPaymentId(id: unknown): id is string {
  return typeof id === "string" && PAYMENT_ID_RE.test(id);
}

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export function randomCode(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
  return out;
}

export function generateApplicationReference(now: Date = new Date()): string {
  return `GMS-ADM-${now.getUTCFullYear()}-${randomCode(8)}`;
}

export function generateWaivedOrderId(): string {
  return `waived_${randomBytes(9).toString("hex")}`;
}

export function paymentRecordPath(orderId: string): string {
  if (!isValidOrderId(orderId)) throw new Error("Invalid order id");
  return `admissions/payments/${orderId}.json`;
}

export function applicationRecordPath(reference: string): string {
  if (!/^GMS-ADM-\d{4}-[A-Z0-9]{8}$/.test(reference)) throw new Error("Invalid reference");
  return `admissions/applications/${reference}.json`;
}

// ---------- signatures ----------

function hmacHex(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(expectedHex: string, givenHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(givenHex)) return false;
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(givenHex, "hex");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function verifyCheckoutSignature(
  input: { orderId: string; paymentId: string; signature: string },
  keySecret: string
): boolean {
  if (!keySecret || !input.orderId || !input.paymentId || !input.signature) return false;
  return safeEqualHex(hmacHex(`${input.orderId}|${input.paymentId}`, keySecret), input.signature);
}

export function verifyWebhookSignature(rawBody: string, signature: string | null, webhookSecret: string): boolean {
  if (!webhookSecret || !signature) return false;
  return safeEqualHex(hmacHex(rawBody, webhookSecret), signature);
}

// ---------- token (httpOnly cookie) ----------

export type PaymentTokenClaims = { orderId: string };
const TOKEN_TYPE = "admission-payment";

export async function signPaymentToken(claims: PaymentTokenClaims, secret: string, ttlSeconds: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ typ: TOKEN_TYPE, oid: claims.orderId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSeconds)
    .sign(new TextEncoder().encode(secret));
}

export async function verifyPaymentToken(token: string, secret: string): Promise<PaymentTokenClaims | null> {
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ["HS256"] });
    if (payload.typ !== TOKEN_TYPE || !isValidOrderId(payload.oid)) return null;
    return { orderId: payload.oid };
  } catch {
    return null;
  }
}

// ---------- state transitions ----------

export function applyPaidTransition(
  record: AdmissionPaymentRecord,
  input: { paymentId: string; via: NonNullable<AdmissionPaymentRecord["paidVia"]>; now: Date }
): { record: AdmissionPaymentRecord; changed: boolean } {
  if (record.status === "created") {
    return {
      changed: true,
      record: { ...record, status: "paid", paymentId: input.paymentId, paidAt: input.now.toISOString(), paidVia: input.via },
    };
  }
  // Already paid/used: idempotent for the same payment, remember any extra payment for refund follow-up.
  if (!record.paymentId || record.paymentId === input.paymentId || record.extraPaymentIds?.includes(input.paymentId)) {
    return { record, changed: false };
  }
  return {
    changed: true,
    record: { ...record, extraPaymentIds: [...(record.extraPaymentIds ?? []), input.paymentId] },
  };
}

export function applyUsedTransition(record: AdmissionPaymentRecord, applicationRef: string, now: Date): AdmissionPaymentRecord {
  if (record.status !== "paid") throw new Error(`Cannot use a payment in state ${record.status}`);
  return { ...record, status: "used", usedAt: now.toISOString(), applicationRef };
}

// ---------- gate ----------

export type GateState = "none" | "pending" | "paid" | "used";
export type GateDecision = { allowed: boolean; state: GateState; httpStatus: 200 | 402 | 403 | 409 };

export function decideGate(claims: PaymentTokenClaims | null, record: AdmissionPaymentRecord | null): GateDecision {
  if (!claims || !record) return { allowed: false, state: "none", httpStatus: 402 };
  if (record.orderId !== claims.orderId) return { allowed: false, state: "none", httpStatus: 403 };
  if (record.status === "used") return { allowed: false, state: "used", httpStatus: 409 };
  if (record.status === "paid" && (record.paymentId || record.paidVia === "waived")) {
    return { allowed: true, state: "paid", httpStatus: 200 };
  }
  return { allowed: false, state: "pending", httpStatus: 402 };
}

// ---------- Razorpay payment entity checks ----------

export type RazorpayPaymentEntity = {
  id?: string;
  order_id?: string | null;
  amount?: number;
  currency?: string;
  status?: string;
};

export function evaluateRazorpayPayment(
  payment: RazorpayPaymentEntity,
  record: AdmissionPaymentRecord
): { ok: true } | { ok: false; reason: string } {
  if (payment.order_id !== record.orderId) return { ok: false, reason: "Payment belongs to a different order" };
  if (payment.status !== "captured" && payment.status !== "authorized") {
    return { ok: false, reason: `Payment status is ${payment.status ?? "unknown"}` };
  }
  if (payment.amount !== record.amountPaise) return { ok: false, reason: "Payment amount does not match the fee" };
  if ((payment.currency ?? "INR") !== record.currency) return { ok: false, reason: "Payment currency mismatch" };
  return { ok: true };
}

export type WebhookPayment = {
  event: "payment.captured" | "order.paid";
  orderId: string;
  paymentId: string;
  amount: number;
  currency: string;
  status: string;
};

export function extractWebhookPayment(body: unknown): WebhookPayment | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { event?: unknown; payload?: { payment?: { entity?: RazorpayPaymentEntity } } };
  if (b.event !== "payment.captured" && b.event !== "order.paid") return null;
  const p = b.payload?.payment?.entity;
  if (!p || !isValidPaymentId(p.id) || !isValidOrderId(p.order_id) || typeof p.amount !== "number") return null;
  return {
    event: b.event,
    orderId: p.order_id,
    paymentId: p.id,
    amount: p.amount,
    currency: p.currency ?? "INR",
    status: p.status ?? "",
  };
}
