import type { Metadata } from "next";
import "bootstrap/dist/css/bootstrap.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "KeySentry Scanner — Free leaked API key scanner",
  description:
    "Paste a public GitHub repo URL and check it for leaked AI API keys and common security mistakes — or run a timed sweep across public code and websites. Free, no account, no limits. Repo scans run entirely in your browser.",
};

// Bootstrap 5.3 reads the colour mode from `data-bs-theme` on <html>.
// This tiny script runs before paint. It honours a stored manual choice
// (localStorage `keysentry-theme`: "light" | "dark" | "system") and
// otherwise matches the visitor's system light/dark setting, following
// it if they change it later. The header toggle in page.tsx writes the
// same key, so the choice survives reloads.
const themeScript = `(function(){try{var key='keysentry-theme';var stored=null;try{stored=window.localStorage.getItem(key);}catch(e){}var m=window.matchMedia('(prefers-color-scheme: dark)');var apply=function(){var mode=stored||'system';var dark=mode==='dark'||(mode==='system'&&m.matches);document.documentElement.setAttribute('data-bs-theme',dark?'dark':'light')};apply();m.addEventListener('change',function(){if(!stored||stored==='system')apply();});}catch(e){}})();`;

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
