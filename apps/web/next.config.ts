import type { NextConfig } from "next";

/**
 * An app preview is a page that an agent wrote. It must not show this app inside itself, where a
 * person could be led to press a button here, nor may its frame go to any other address.
 */
const policy = "frame-ancestors 'none'; frame-src http://*.localhost:*";

const config: NextConfig = {
  // The workspace packages export TypeScript source.
  transpilePackages: ["@artisan/core", "@artisan/runner"],
  headers: () =>
    Promise.resolve([
      { source: "/:path*", headers: [{ key: "Content-Security-Policy", value: policy }] },
    ]),
};

export default config;
