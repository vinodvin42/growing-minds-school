"use client";

import { useCallback, useEffect, useState } from "react";
import type { AdmissionFeeSettings, SiteContent } from "@/types/content";
import { AdminBadge, AdminCellText, AdminCollapsibleSection, AdminTable } from "@/components/admin/AdminListUi";

type PaymentRow = {
  reference: string;
  orderId: string;
  status: "created" | "paid" | "used";
  parentName: string;
  parentEmail: string;
  parentPhone: string;
  applyingForStandard: string;
  amount: string;
  paymentId: string | null;
  extraPaymentIds: string[];
  paidVia: string | null;
  createdAt: string;
  paidAt: string | null;
  usedAt: string | null;
};

const STATUS_LABEL: Record<PaymentRow["status"], { text: string; tone: "default" | "success" | "muted" | "warning" }> = {
  created: { text: "Not paid", tone: "muted" },
  paid: { text: "Paid — form pending", tone: "warning" },
  used: { text: "Application submitted", tone: "success" },
};

function formatDate(iso: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default function AdmissionPaymentsAdmin({
  content,
  setContent,
}: {
  content: SiteContent;
  setContent: (c: SiteContent) => void;
}) {
  const fee: AdmissionFeeSettings = content.settings.admissionFee ?? { enabled: true, amountInr: 500, label: "" };
  const updateFee = (patch: Partial<AdmissionFeeSettings>) =>
    setContent({ ...content, settings: { ...content.settings, admissionFee: { ...fee, ...patch } } });

  const [rows, setRows] = useState<PaymentRow[] | null>(null);
  const [error, setError] = useState("");
  const [showUnpaid, setShowUnpaid] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await fetch("/api/admin/admission-payments", { cache: "no-store" });
      const data = await res.json();
      if (!data.success) throw new Error(data.message || "Failed to load");
      setRows(data.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
      setRows([]);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data load
    void load();
  }, [load]);

  const visible = (rows ?? []).filter((r) => showUnpaid || r.status !== "created");
  const paidCount = (rows ?? []).filter((r) => r.status !== "created").length;
  const submittedCount = (rows ?? []).filter((r) => r.status === "used").length;

  return (
    <>
      <AdminCollapsibleSection
        title="Application Fee"
        hint="Parents pay this fee online (Razorpay) before they can fill the admission form. Click “Save Website” after changing."
        defaultOpen
      >
        <div className="row g-3">
          <div className="col-md-4">
            <div className="admin-field">
              <label className="admin-field__label" htmlFor="adm-fee-enabled">Online fee</label>
              <div className="form-check form-switch">
                <input
                  id="adm-fee-enabled"
                  className="form-check-input"
                  type="checkbox"
                  checked={fee.enabled}
                  onChange={(e) => updateFee({ enabled: e.target.checked })}
                />
                <label className="form-check-label" htmlFor="adm-fee-enabled">
                  {fee.enabled ? "Required before the form" : "Off — form is free"}
                </label>
              </div>
            </div>
          </div>
          <div className="col-md-4">
            <div className="admin-field">
              <label className="admin-field__label" htmlFor="adm-fee-amount">Amount (₹ INR)</label>
              <input
                id="adm-fee-amount"
                className="form-control"
                type="number"
                min={1}
                max={100000}
                step={1}
                value={fee.amountInr}
                onChange={(e) => updateFee({ amountInr: Number(e.target.value) })}
              />
            </div>
          </div>
          <div className="col-md-4">
            <div className="admin-field">
              <label className="admin-field__label" htmlFor="adm-fee-label">Label (optional)</label>
              <input
                id="adm-fee-label"
                className="form-control"
                maxLength={80}
                placeholder="e.g. Academic Year 2026–27"
                value={fee.label ?? ""}
                onChange={(e) => updateFee({ label: e.target.value })}
              />
            </div>
          </div>
        </div>
        <p className="admin-hint mb-0">
          Razorpay keys are set as environment variables (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET),
          not here. If they are missing, parents see a “contact the school” message.
        </p>
      </AdminCollapsibleSection>

      <AdminCollapsibleSection
        title="Admission Payments & Applications"
        hint={`${paidCount} paid · ${submittedCount} applications submitted. Read-only.`}
        count={visible.length}
        defaultOpen
      >
        <div className="d-flex flex-wrap gap-2 align-items-center mb-3">
          <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => void load()}>
            <i className="fas fa-sync-alt me-1" aria-hidden="true" /> Refresh
          </button>
          <div className="form-check mb-0">
            <input
              id="adm-show-unpaid"
              className="form-check-input"
              type="checkbox"
              checked={showUnpaid}
              onChange={(e) => setShowUnpaid(e.target.checked)}
            />
            <label className="form-check-label" htmlFor="adm-show-unpaid">Show unpaid / abandoned attempts</label>
          </div>
        </div>

        {error && <div className="alert alert-danger">{error}</div>}
        {rows === null ? (
          <p className="admin-hint">Loading…</p>
        ) : visible.length === 0 ? (
          <p className="admin-hint">No admission payments yet.</p>
        ) : (
          <AdminTable>
            <thead>
              <tr>
                <th>Reference</th>
                <th>Parent</th>
                <th>Standard</th>
                <th>Amount</th>
                <th>Payment ID</th>
                <th>Status</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <tr key={r.orderId}>
                  <AdminCellText primary={r.reference} secondary={r.orderId} truncate={false} />
                  <AdminCellText primary={r.parentName} secondary={`${r.parentPhone} · ${r.parentEmail}`} />
                  <td>{r.applyingForStandard.toUpperCase()}</td>
                  <td>{r.amount}</td>
                  <td>
                    <code>{r.paymentId ?? "—"}</code>
                    {r.extraPaymentIds.length > 0 && (
                      <div className="text-danger small">
                        Extra payment(s): {r.extraPaymentIds.join(", ")} — refund needed
                      </div>
                    )}
                  </td>
                  <td>
                    <AdminBadge tone={STATUS_LABEL[r.status]?.tone ?? "default"}>
                      {STATUS_LABEL[r.status]?.text ?? r.status}
                    </AdminBadge>
                  </td>
                  <td>
                    {formatDate(r.usedAt ?? r.paidAt ?? r.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        )}
      </AdminCollapsibleSection>
    </>
  );
}
