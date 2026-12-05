import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentStudentProfile } from "@/lib/student-auth";
import StudentLoginForm from "@/components/student/StudentLoginForm";
import StudentInstallBanner from "@/components/student/StudentInstallBanner";

export default async function StudentLoginPage() {
  const student = await getCurrentStudentProfile();
  if (student) {
    redirect("/student/dashboard");
  }

  return (
    <div className="student-login-screen">
      <StudentInstallBanner />
      <main className="student-portal__main flex-grow-1">
        <StudentLoginForm />
      </main>
      <footer className="student-login-screen__footer">
        <Link href="/install-app">How to install the app</Link>
        <span aria-hidden="true">·</span>
        <Link href="/">School website</Link>
      </footer>
    </div>
  );
}
