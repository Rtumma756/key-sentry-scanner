import type { Metadata } from "next";
import "bootstrap/dist/css/bootstrap.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "KeySentry Scanner — Free leaked API key scanner",
  description:
    "Paste a public GitHub repo URL and check it for leaked AI API keys and common security mistakes — or run a timed sweep across public code and websites. Free, no account, no limits. Repo scans run entirely in your browser.",
};

// Bootstrap 5.3 reads the colour mode from `data-bs-theme` on <html>.
// This tiny script runs before paint, matches the visitor's system
// light/dark setting, and follows it if they change it later.
const themeScript = `(function(){try{var m=window.matchMedia('(prefers-color-scheme: dark)');var apply=function(){document.documentElement.setAttribute('data-bs-theme',m.matches?'dark':'light')};apply();m.addEventListener('change',apply);}catch(e){}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
