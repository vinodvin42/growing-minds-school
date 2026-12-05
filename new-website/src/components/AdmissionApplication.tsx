"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import AdmissionForm, { type AdmissionSubmitResult } from "@/components/AdmissionForm";
import {
  AdmissionField,
  ADMISSION_INPUT_CLASS,
  ADMISSION_SELECT_CLASS,
  STANDARD_OPTIONS,
} from "@/components/AdmissionFormUi";
import { brandColors } from "@/data/brand-colors";
import styles from "./AdmissionApplication.module.css";

const SCHOOL_PHONE = "+91 97685 32431";
const CHECKOUT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

type StatusResponse = {
  configured: boolean;
  fee: { enabled: boolean; amountInr: number; label: string };
  state: "none" | "pending" | "paid" | "used";
  reference?: string;
  paymentId?: string | null;
  amount?: string | null;
  paidAt?: string | null;
  waived?: boolean;
  prefill?: { parentName: string; parentEmail: string; parentPhone: string; applyingForStandard: string };
};

type Notice = { tone: "danger" | "warning" | "info" | "success"; text: string } | null;

// Minimal typing for Razorpay Checkout (loaded from their CDN).
type RazorpaySuccess = { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };
type RazorpayInstance = { open: () => void; on: (event: string, cb: (resp: { error?: { description?: string } }) => void) => void };
type RazorpayCtor = new (options: Record<string, unknown>) => RazorpayInstance;
declare global {
  interface Window {
    Razorpay?: RazorpayCtor;
  }
}

function loadCheckoutScript(): Promise<RazorpayCtor> {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve(window.Razorpay);
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${CHECKOUT_SRC}"]`);
    const script = existing ?? document.createElement("script");
    const done = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error("Checkout unavailable")));
    script.addEventListener("load", done, { once: true });
    script.addEventListener("error", () => reject(new Error("Could not load the payment window")), { once: true });
    if (!existing) {
      script.src = CHECKOUT_SRC;
      script.async = true;
      document.body.appendChild(script);
    }
  });
}

function formatInr(amount: number) {
  return `₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function Stepper({ current }: { current: 1 | 2 | 3 }) {
  const steps = ["Pay application fee", "Fill the form", "Submitted"];
  return (
    <ol className={styles.stepper} aria-label="Application progress">
      {steps.map((label, i) => {
        const n = (i + 1) as 1 | 2 | 3;
        const state = n < current ? "done" : n === current ? "current" : "todo";
        return (
          <li
            key={label}
            className={`${styles.step} ${styles[`step_${state}`]}`}
            aria-current={state === "current" ? "step" : undefined}
          >
            <span className={styles.stepDot}>
              {state === "done" ? <i className="fas fa-check" aria-hidden="true" /> : n}
            </span>
            <span className={styles.stepLabel}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export default function AdmissionApplication() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [paying, setPaying] = useState(false);
  const [submitted, setSubmitted] = useState<AdmissionSubmitResult | null>(null);
  const topRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async (): Promise<StatusResponse | null> => {
    try {
      const res = await fetch("/api/admission/payment/status", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as StatusResponse;
      setStatus(data);
      setLoadError(false);
      return data;
    } catch {
      setLoadError(true);
      return null;
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial status load from the server
    void refresh();
  }, [refresh]);

  function scrollTop() {
    topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function verifyPayment(resp: RazorpaySuccess) {
    setNotice({ tone: "info", text: "Payment received — confirming with the bank…" });
    try {
      const res = await fetch("/api/admission/payment/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(resp),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Payment could not be verified.");
      setNotice({ tone: "success", text: `Payment successful. Payment ID: ${data.paymentId}` });
    } catch (err) {
      // The webhook / status reconcile may still confirm it — re-check before showing an error.
      const latest = await refresh();
      if (latest?.state === "paid") return;
      setNotice({
        tone: "danger",
        text: `${err instanceof Error ? err.message : "Payment could not be verified."} If money was deducted, please wait a minute and click “Check payment status”, or call ${SCHOOL_PHONE} with your payment ID ${resp.razorpay_payment_id}.`,
      });
    } finally {
      await refresh();
      setPaying(false);
      scrollTop();
    }
  }

  async function handlePay(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setNotice(null);
    setPaying(true);

    try {
      const res = await fetch("/api/admission/payment/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentName: String(fd.get("payParentName") || ""),
          parentEmail: String(fd.get("payParentEmail") || ""),
          parentPhone: String(fd.get("payParentPhone") || "").replace(/\D/g, "").slice(-10),
          applyingForStandard: String(fd.get("payStandard") || ""),
        }),
      });
      const order = await res.json();

      if (res.status === 409 || order.waived) {
        await refresh();
        setPaying(false);
        return;
      }
      if (!res.ok || !order.success) {
        if (res.status === 503) await refresh();
        throw new Error(order.message || "Could not start the payment.");
      }

      const Razorpay = await loadCheckoutScript();
      const rzp = new Razorpay({
        key: order.keyId,
        order_id: order.orderId,
        amount: order.amountPaise,
        currency: order.currency,
        name: "Growing Minds English School",
        description: `Admission application fee · Ref ${order.reference}`,
        prefill: order.prefill,
        notes: { reference: order.reference },
        theme: { color: brandColors.orange },
        handler: (resp: RazorpaySuccess) => void verifyPayment(resp),
        modal: {
          ondismiss: () => {
            setPaying(false);
            setNotice({ tone: "warning", text: "Payment was cancelled. You can try again whenever you are ready." });
          },
        },
      });
      rzp.on("payment.failed", (resp) => {
        setNotice({
          tone: "danger",
          text: `Payment failed: ${resp.error?.description || "the bank declined the transaction"}. No application was created — please try again.`,
        });
      });
      rzp.open();
    } catch (err) {
      setPaying(false);
      setNotice({ tone: "danger", text: err instanceof Error ? err.message : "Could not start the payment." });
    }
  }

  async function checkAgain() {
    setNotice(null);
    const latest = await refresh();
    if (latest && latest.state !== "paid") {
      setNotice({
        tone: "warning",
        text: "We have not received a confirmed payment yet. If money was deducted, it can take a few minutes — please check again shortly.",
      });
    }
  }

  // ---------- render ----------

  if (submitted) {
    return (
      <div ref={topRef}>
        <Stepper current={3} />
        <div className={styles.receipt} role="status">
          <div className={styles.receiptIcon}>
            <i className="fas fa-check-circle" aria-hidden="true" />
          </div>
          <h3 className={styles.receiptTitle}>Application submitted</h3>
          <p className="mb-3">{submitted.message}</p>
          <dl className={styles.receiptList}>
            <dt>Application reference</dt>
            <dd><strong>{submitted.reference}</strong></dd>
            {submitted.amount && (
              <>
                <dt>Fee paid</dt>
                <dd>{submitted.amount}</dd>
              </>
            )}
            {submitted.paymentId && (
              <>
                <dt>Payment ID</dt>
                <dd><code>{submitted.paymentId}</code></dd>
              </>
            )}
          </dl>
          <p className={styles.muted}>
            Please save this reference number. Our admission team will contact you within 3–5 working days.
          </p>
          <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => window.print()}>
            <i className="fas fa-print me-2" aria-hidden="true" />
            Print / save this page
          </button>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className={styles.loading}>
        {loadError ? (
          <div className="alert alert-danger">
            Could not load the application. Please refresh the page or call {SCHOOL_PHONE}.
            <button type="button" className="btn btn-sm btn-outline-danger ms-2" onClick={() => void refresh()}>
              Retry
            </button>
          </div>
        ) : (
          <>
            <span className="spinner-border spinner-border-sm me-2" aria-hidden="true" /> Loading application…
          </>
        )}
      </div>
    );
  }

  const noticeEl = notice && (
    <div className={`alert alert-${notice.tone} admission-form-alert`} role={notice.tone === "danger" ? "alert" : "status"}>
      {notice.text}
    </div>
  );

  if (status.state === "paid") {
    return (
      <div ref={topRef}>
        <Stepper current={2} />
        {noticeEl}
        <div className={styles.paidBanner}>
          <i className="fas fa-receipt me-2" aria-hidden="true" />
          <span>
            {status.waived ? (
              <>Application reference <strong>{status.reference}</strong>.</>
            ) : (
              <>
                Fee of <strong>{status.amount}</strong> received · Payment ID <code>{status.paymentId}</code> · Ref{" "}
                <strong>{status.reference}</strong>.
              </>
            )}{" "}
            You can now fill the form (this page stays unlocked for 48 hours on this device).
          </span>
        </div>
        <AdmissionForm
          prefill={status.prefill}
          onSubmitted={(r) => {
            setSubmitted(r);
            setNotice(null);
            scrollTop();
          }}
          onSessionLost={(message) => {
            setNotice({ tone: "warning", text: message });
            void refresh();
            scrollTop();
          }}
        />
      </div>
    );
  }

  const { fee } = status;
  const feeText = fee.enabled ? formatInr(fee.amountInr) : null;

  return (
    <div ref={topRef}>
      <Stepper current={1} />
      {noticeEl}

      {status.state === "used" && (
        <div className="alert alert-info">
          The application for your previous payment has already been submitted. To apply for another child, start a
          new application below.
        </div>
      )}

      {!status.configured ? (
        <div className={styles.payCard}>
          <h3 className={styles.payTitle}>
            <i className="fas fa-info-circle me-2" aria-hidden="true" />
            Online payment is not available right now
          </h3>
          <p className="mb-2">
            Please contact the school office to complete your admission application — call{" "}
            <a href="tel:+919768532431">{SCHOOL_PHONE}</a> or visit us during office hours.
          </p>
        </div>
      ) : (
        <form className={styles.payCard} onSubmit={handlePay}>
          <div className={styles.payHeader}>
            <div>
              <h3 className={styles.payTitle}>
                Step 1: {fee.enabled ? "Pay the application fee" : "Start your application"}
              </h3>
              <p className={styles.muted}>
                {fee.enabled
                  ? "The admission form opens as soon as your payment is confirmed."
                  : "Tell us who is applying, then fill the admission form."}
              </p>
            </div>
            {feeText && (
              <div className={styles.feeAmount} aria-label={`Application fee ${feeText}`}>
                <span className={styles.feeValue}>{feeText}</span>
                <span className={styles.feeLabel}>{fee.label || "Application fee"}</span>
              </div>
            )}
          </div>

          {status.state === "pending" && (
            <div className="alert alert-warning d-flex flex-wrap align-items-center gap-2">
              <span>Already paid but the form didn’t open?</span>
              <button type="button" className="btn btn-sm btn-outline-dark" onClick={() => void checkAgain()}>
                Check payment status
              </button>
            </div>
          )}

          <div className="row g-3">
            <div className="col-md-6">
              <AdmissionField id="payParentName" label="Parent / Guardian Name" icon="fa-user" required>
                <input
                  id="payParentName"
                  name="payParentName"
                  className={ADMISSION_INPUT_CLASS}
                  autoComplete="name"
                  minLength={2}
                  maxLength={100}
                  required
                />
              </AdmissionField>
            </div>
            <div className="col-md-6">
              <AdmissionField id="payParentPhone" label="Mobile Number" icon="fa-phone" required>
                <input
                  id="payParentPhone"
                  name="payParentPhone"
                  type="tel"
                  inputMode="numeric"
                  className={ADMISSION_INPUT_CLASS}
                  autoComplete="tel-national"
                  placeholder="10-digit mobile"
                  pattern="[6-9][0-9]{9}"
                  required
                />
              </AdmissionField>
            </div>
            <div className="col-md-6">
              <AdmissionField id="payParentEmail" label="Email" icon="fa-envelope" required hint="Receipt and confirmation are sent here">
                <input
                  id="payParentEmail"
                  name="payParentEmail"
                  type="email"
                  className={ADMISSION_INPUT_CLASS}
                  autoComplete="email"
                  required
                />
              </AdmissionField>
            </div>
            <div className="col-md-6">
              <AdmissionField id="payStandard" label="Applying for Standard" icon="fa-graduation-cap" required>
                <select id="payStandard" name="payStandard" className={ADMISSION_SELECT_CLASS} required defaultValue="">
                  <option value="">Select standard</option>
                  {STANDARD_OPTIONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </AdmissionField>
            </div>
          </div>

          <div className={styles.payActions}>
            <button type="submit" className="btn btn-gradient-orange btn-lg" disabled={paying}>
              {paying ? (
                <>
                  <span className="spinner-border spinner-border-sm me-2" aria-hidden="true" />
                  Opening secure payment…
                </>
              ) : fee.enabled ? (
                <>
                  <i className="fas fa-lock me-2" aria-hidden="true" />
                  {`Pay ${feeText} & continue`}
                </>
              ) : (
                <>
                  Continue to form <i className="fas fa-arrow-right ms-2" aria-hidden="true" />
                </>
              )}
            </button>
            {fee.enabled && (
              <p className={styles.muted}>
                Secure payment by Razorpay — UPI, cards, net banking and wallets. One payment covers one
                application.
              </p>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
