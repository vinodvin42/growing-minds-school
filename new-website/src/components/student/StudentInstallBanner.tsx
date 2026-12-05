"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { isStandalonePwa } from "@/lib/pwa-client";

const DISMISS_KEY = "student-install-banner-dismissed";

/**
 * Small, dismissible install hint on the login screen. Decided after mount so the
 * server and client render the same markup (no hydration mismatch), and never
 * shown inside the installed app.
 */
export default function StudentInstallBanner() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (isStandalonePwa() || localStorage.getItem(DISMISS_KEY)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- client-only environment check
    setShow(true);
  }, []);

  if (!show) return null;

  return (
    <div className="student-install-banner" role="region" aria-label="Install the app">
      <i className="fas fa-mobile-alt" aria-hidden="true" />
      <span className="student-install-banner__text">Get the app on your home screen</span>
      <Link href="/install-app" className="student-install-banner__cta">
        Install
      </Link>
      <button
        type="button"
        className="student-install-banner__close"
        aria-label="Dismiss"
        onClick={() => {
          localStorage.setItem(DISMISS_KEY, "1");
          setShow(false);
        }}
      >
        <i className="fas fa-times" aria-hidden="true" />
      </button>
    </div>
  );
}
