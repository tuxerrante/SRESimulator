import type { Metadata } from "next";
import { connection } from "next/server";
import Script from "next/script";
import { Geist, Geist_Mono } from "next/font/google";
import { MaintenanceBanner } from "@/components/layout/MaintenanceBanner";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const TITLE = "SRE Simulator";
const DESCRIPTION =
  "A free browser game: an AI breaks a simulated Kubernetes or OpenShift cluster, and you investigate and fix it.";

export async function generateMetadata(): Promise<Metadata> {
  // Link previews need absolute addresses, and the public one is known only
  // when the server runs: without this the build would fix a wrong one.
  await connection();
  const origin = process.env.PUBLIC_APP_ORIGIN?.trim() ?? "";
  return {
    metadataBase: URL.canParse(origin) ? new URL(origin) : undefined,
    title: TITLE,
    description: DESCRIPTION,
    openGraph: {
      title: TITLE,
      description: DESCRIPTION,
      siteName: TITLE,
      type: "website",
      url: "./",
    },
    twitter: { card: "summary_large_image" },
  };
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <Script
          id="sentry-browser-runtime-config"
          strategy="afterInteractive"
          src="/api/telemetry/browser-config"
        />
        <MaintenanceBanner />
        {children}
      </body>
    </html>
  );
}
