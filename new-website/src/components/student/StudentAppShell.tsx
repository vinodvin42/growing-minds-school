"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { StudentProfile } from "@/types/student";
import StudentBottomNav from "@/components/student/StudentBottomNav";
import { StudentNotificationProvider } from "@/components/student/StudentNotificationProvider";
import StudentReminderBanner from "@/components/student/StudentReminderBanner";
import StudentPushEnable from "@/components/student/StudentPushEnable";
import { images } from "@/data/images";

const TITLES: Record<string, string> = {
  "/student/dashboard": "Home",
  "/student/homework": "Homework",
  "/student/calendar": "Calendar",
  "/student/messages": "Notices",
  "/student/fees": "Fees",
  "/student/profile": "Profile",
};

function titleFor(pathname: string | null): string {
  if (!pathname) return "Growing Minds";
  const match = Object.keys(TITLES).find((p) => pathname === p || pathname.startsWith(`${p}/`));
  return match ? TITLES[match] : "Growing Minds";
}

/**
 * Standard mobile app shell: compact sticky top bar, scrolling content,
 * fixed bottom tab bar. Greeting + "new from school" only appear on Home.
 */
export default function StudentAppShell({
  student,
  children,
}: {
  student: StudentProfile;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const isHome = pathname === "/student/dashboard";
  const initial = student.name.trim().charAt(0).toUpperCase() || "?";
  const firstName = student.name.split(" ")[0];

  return (
    <StudentNotificationProvider studentId={student.id}>
      <div className="student-app student-app--v2">
        <header className="student-topbar">
          <div className="student-topbar__inner">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={images.favicon} alt="" className="student-topbar__logo" width={32} height={32} />
            <h1 className="student-topbar__title">{isHome ? "Growing Minds" : titleFor(pathname)}</h1>
            <Link
              href="/student/profile"
              className="student-topbar__avatar"
              aria-label={`Profile — ${student.name}`}
            >
              {initial}
            </Link>
          </div>
        </header>

        <main className="student-app__body">
          {isHome && (
            <section className="student-hello" aria-label="Student">
              <span className="student-hello__greeting">Hello, {firstName} 👋</span>
              <span className="student-hello__meta">
                {student.standard}
                {student.section ? ` · Sec ${student.section}` : ""}
                {student.rollNumber ? ` · Roll ${student.rollNumber}` : ""}
              </span>
            </section>
          )}
          <StudentPushEnable />
          {isHome && <StudentReminderBanner />}
          {children}
        </main>
        <StudentBottomNav />
      </div>
    </StudentNotificationProvider>
  );
}
