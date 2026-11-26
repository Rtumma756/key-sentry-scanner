import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "KeySentry Scanner — Free leaked API key scanner",
  description:
    "Paste a public GitHub repo URL and check it for leaked AI API keys and common security mistakes — or run a timed sweep across public code and websites. Free, no account, no limits. Repo scans run entirely in your browser.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
