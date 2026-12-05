"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { clearSavedStudentAccount } from "@/lib/student-account-client";
import { clearStudentLastSeen } from "@/lib/student-seen-client";

export default function StudentLogoutButton({ studentId }: { studentId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function logout() {
    setBusy(true);
    try {
      await fetch("/api/student/auth/logout", { method: "POST", credentials: "same-origin" });
    } finally {
      // Drop cached portal pages so the next person on this phone cannot see them offline.
      if ("caches" in window) {
        const keys = await caches.keys().catch(() => [] as string[]);
        await Promise.all(keys.filter((k) => k.startsWith("pages") || k === "apis" || k === "others").map((k) => caches.delete(k)));
      }
      clearSavedStudentAccount();
      clearStudentLastSeen(studentId);
      router.replace("/student/login");
      router.refresh();
    }
  }

  return (
    <button type="button" className="student-logout-btn" onClick={logout} disabled={busy}>
      <i className="fas fa-sign-out-alt" aria-hidden="true" />
      {busy ? "Signing out…" : "Sign out"}
    </button>
  );
}
