import type { Metadata, Viewport } from "next";
import "./fonts.css";
import "./globals.css";
import { NavigationProgress } from "@/components/NavigationProgress";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.APP_URL || "http://localhost:3000"),
  title: { default: "Mistři Evropy – Bělehrad 1976", template: "%s · Mistři Evropy 1976" },
};

export const viewport: Viewport = {
  themeColor: "#0f0d0b",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="cs">
      <body className="antialiased">
        <NavigationProgress />
        {children}
      </body>
    </html>
  );
}
