import type { NextConfig } from "next";

const config: NextConfig = {
  // The workspace packages export TypeScript source.
  transpilePackages: ["@artisan/core", "@artisan/runner"],
};

export default config;
