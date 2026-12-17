import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Database drivers load native/WASM files at run time: keep them out of the bundle.
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
};

export default config;
