import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import "./globals.css";

export const metadata: Metadata = {
  title: "Permission System",
  description: "ReBAC + ABAC authorization admin",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen font-sans antialiased">
        <div className="mx-auto flex max-w-[1400px] flex-col gap-6 px-4 py-4 md:flex-row md:px-6 md:py-6">
          <aside className="md:w-48 md:shrink-0">
            <div className="mb-4 px-3">
              <div className="text-sm font-semibold">Permission System</div>
              <div className="text-xs text-ink-3">ReBAC · ABAC · Audit</div>
            </div>
            <Nav />
          </aside>
          <main className="min-w-0 flex-1">{children}</main>
        </div>
      </body>
    </html>
  );
}
