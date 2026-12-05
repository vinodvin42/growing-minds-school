import type { Metadata, Viewport } from "next";
import { PWA } from "@/lib/pwa";

export const metadata: Metadata = {
  title: "Student Portal",
  description: "Growing Minds student and parent portal.",
  robots: { index: false, follow: false },
  appleWebApp: {
    capable: true,
    title: PWA.shortName,
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  themeColor: PWA.themeColor,
  viewportFit: "cover",
};

export const dynamic = "force-dynamic";

export default function StudentPortalLayout({ children }: { children: React.ReactNode }) {
  return <div className="student-portal">{children}</div>;
}
