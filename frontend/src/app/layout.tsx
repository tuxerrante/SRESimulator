import type { Metadata } from "next";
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

export const metadata: Metadata = {
  title: "SRE Simulator",
  description: "The Break-Fix Game for Kubernetes and OpenShift",
};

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
