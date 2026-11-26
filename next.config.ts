import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // No static export: the Timed sweep's website fetcher (/api/fetch)
  // needs a server function, so this builds as a normal Next.js app.
  // The repo scan itself still runs entirely in the visitor's browser.
  // No environment variables are needed.
};

export default nextConfig;
