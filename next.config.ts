import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Fully static export: the whole scan runs in the visitor's browser,
  // there is no server. Build output goes to out/.
  output: "export",
};

export default nextConfig;
