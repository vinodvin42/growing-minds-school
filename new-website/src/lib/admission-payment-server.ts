import { cookies } from "next/headers";
import { getSiteContent } from "@/lib/content";
import { readStorageJson, writeStorageJson } from "@/lib/storage/index";
import {
  applyPaidTransition,
  decideGate,
  evaluateRazorpayPayment,
  normalizeFeeConfig,
  paymentRecordPath,
  signPaymentToken,
  verifyPaymentToken,
  isValidOrderId,
  type AdmissionFeeConfig,
  type AdmissionPaymentRecord,
  type GateDecision,
  type PaymentTokenClaims,
  type RazorpayPaymentEntity,
} from "@/lib/admission-payment";

export const ADMISSION_PAY_COOKIE = "gms_admission_pay";
export const ADMISSION_PAY_TTL_SECONDS = 60 * 60 * 48; // 48h

const RAZORPAY_API = "https://api.razorpay.com/v1";

export type RazorpayEnv = { keyId: string; keySecret: string; webhookSecret: string | null };

export function getRazorpayEnv(): RazorpayEnv | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret, webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || null };
}

/** Secret used to sign the paid-application cookie. Never falls back to a constant in production. */
export function getAdmissionTokenSecret(): string | null {
  const secret =
    process.env.ADMISSION_TOKEN_SECRET?.trim() ||
    process.env.RAZORPAY_KEY_SECRET?.trim() ||
    process.env.ADMIN_PASSWORD?.trim();
  if (secret) return secret;
  return process.env.NODE_ENV === "production" ? null : "dev-admission-secret-change-in-production";
}

/** "optional" (default): enforce the Razorpay payment lookup only when it succeeds; "required": fail if it can't be done; "off": signature only. */
export function paymentFetchMode(): "required" | "optional" | "off" {
  const v = process.env.RAZORPAY_VERIFY_PAYMENT_FETCH?.trim().toLowerCase();
  return v === "required" || v === "off" ? v : "optional";
}

export async function getAdmissionFeeConfig(): Promise<AdmissionFeeConfig> {
  const content = await getSiteContent();
  return normalizeFeeConfig(content.settings.admissionFee);
}

// ---------- storage ----------

export async function readPaymentRecord(orderId: string): Promise<AdmissionPaymentRecord | null> {
  if (!isValidOrderId(orderId)) return null;
  return readStorageJson<AdmissionPaymentRecord>(paymentRecordPath(orderId));
}

export async function writePaymentRecord(record: AdmissionPaymentRecord): Promise<void> {
  await writeStorageJson(paymentRecordPath(record.orderId), record);
}

/** Best-effort in-process lock so concurrent verify/webhook/submit calls on one instance don't interleave. */
const locks = new Map<string, Promise<unknown>>();
export async function withOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(orderId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  locks.set(orderId, run);
  try {
    return await run;
  } finally {
    if (locks.get(orderId) === run) locks.delete(orderId);
  }
}

export async function markOrderPaid(
  orderId: string,
  paymentId: string,
  via: NonNullable<AdmissionPaymentRecord["paidVia"]>
): Promise<AdmissionPaymentRecord | null> {
  return withOrderLock(orderId, async () => {
    const record = await readPaymentRecord(orderId);
    if (!record) return null;
    const result = applyPaidTransition(record, { paymentId, via, now: new Date() });
    if (result.changed) await writePaymentRecord(result.record);
    return result.record;
  });
}

// ---------- cookie ----------

export async function setAdmissionPayCookie(orderId: string): Promise<boolean> {
  const secret = getAdmissionTokenSecret();
  if (!secret) return false;
  const token = await signPaymentToken({ orderId }, secret, ADMISSION_PAY_TTL_SECONDS);
  const store = await cookies();
  store.set(ADMISSION_PAY_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: ADMISSION_PAY_TTL_SECONDS,
    path: "/",
  });
  return true;
}

export async function clearAdmissionPayCookie(): Promise<void> {
  const store = await cookies();
  store.set(ADMISSION_PAY_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
}

export async function readAdmissionPayClaims(): Promise<PaymentTokenClaims | null> {
  const secret = getAdmissionTokenSecret();
  if (!secret) return null;
  const store = await cookies();
  const token = store.get(ADMISSION_PAY_COOKIE)?.value;
  if (!token) return null;
  return verifyPaymentToken(token, secret);
}

export type AdmissionGate = {
  decision: GateDecision;
  claims: PaymentTokenClaims | null;
  record: AdmissionPaymentRecord | null;
};

export async function getAdmissionGate(): Promise<AdmissionGate> {
  const claims = await readAdmissionPayClaims();
  const record = claims ? await readPaymentRecord(claims.orderId) : null;
  return { decision: decideGate(claims, record), claims, record };
}

// ---------- Razorpay REST (fetch + basic auth, no SDK) ----------

function authHeader(env: RazorpayEnv): string {
  return `Basic ${Buffer.from(`${env.keyId}:${env.keySecret}`).toString("base64")}`;
}

export type RazorpayOrder = { id: string; amount: number; currency: string; status: string };

export async function razorpayCreateOrder(
  env: RazorpayEnv,
  input: { amountPaise: number; receipt: string; notes: Record<string, string> }
): Promise<RazorpayOrder> {
  const res = await fetch(`${RAZORPAY_API}/orders`, {
    method: "POST",
    headers: { Authorization: authHeader(env), "Content-Type": "application/json" },
    body: JSON.stringify({ amount: input.amountPaise, currency: "INR", receipt: input.receipt, notes: input.notes }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => null)) as (RazorpayOrder & { error?: { description?: string } }) | null;
  if (!res.ok || !data?.id) {
    throw new Error(`Razorpay order failed (${res.status}): ${data?.error?.description ?? "unknown error"}`);
  }
  return data;
}

/** Returns null when Razorpay can't be reached / rejects the lookup (caller decides how strict to be). */
export async function razorpayFetchPayment(env: RazorpayEnv, paymentId: string): Promise<RazorpayPaymentEntity | null> {
  try {
    const res = await fetch(`${RAZORPAY_API}/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: authHeader(env) },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`Razorpay payment lookup returned ${res.status}`);
      return null;
    }
    return (await res.json()) as RazorpayPaymentEntity;
  } catch (err) {
    console.warn("Razorpay payment lookup failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Used by the status endpoint to recover payments when the browser closed before /verify and no webhook arrived. */
export async function reconcilePendingOrder(record: AdmissionPaymentRecord): Promise<AdmissionPaymentRecord> {
  const env = getRazorpayEnv();
  if (!env || record.status !== "created" || !record.orderId.startsWith("order_")) return record;
  try {
    const res = await fetch(`${RAZORPAY_API}/orders/${encodeURIComponent(record.orderId)}/payments`, {
      headers: { Authorization: authHeader(env) },
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return record;
    const data = (await res.json()) as { items?: RazorpayPaymentEntity[] };
    const good = data.items?.find((p) => p.id && evaluateRazorpayPayment(p, record).ok);
    if (!good?.id) return record;
    return (await markOrderPaid(record.orderId, good.id, "reconcile")) ?? record;
  } catch {
    return record;
  }
}

// ---------- tiny best-effort rate limiter (per instance) ----------

const hits = new Map<string, number[]>();
export function rateLimited(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return list.length > limit;
}

export function clientIp(request: Request): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown"
  );
}

/**
 * Admission data (Aadhaar, birth certificates, addresses) must never land in a
 * public place. With GitHub storage, refuse to take payments or documents unless
 * the storage repo is confirmed private.
 */
export async function admissionStorageIsPrivate(): Promise<boolean> {
  const { storageBackend } = await import("@/lib/storage/config");
  if (storageBackend() !== "github") return true;
  const { isGithubRepoPrivate } = await import("@/lib/storage/github");
  return isGithubRepoPrivate();
}

export const ADMISSION_STORAGE_NOT_PRIVATE_MESSAGE =
  "Online applications are temporarily unavailable. Please contact the school office to apply.";
