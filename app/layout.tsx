import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Product Database",
  description: "Import and browse repair, activation, and replacement records.",
  applicationName: "Product Database",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Product Database", statusBarStyle: "default" },
  icons: { icon: "/app-icon-192.png", apple: "/apple-touch-icon.png" },
};

export const viewport: Viewport = { themeColor: "#102e34" };

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}<script src="/register-sw.js" defer /></body>
    </html>
  );
}
