import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { createServer } from "vite";

/** Serves the app as `pnpm dev` would in a sandbox, where the repo is in `/workspace`. */
export async function serveReactApp() {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const cache = await mkdtemp(join(tmpdir(), "artisan-react-app-"));
  const vite = await createServer({
    root,
    configFile: false,
    logLevel: "error",
    // Its usual place is shared by every run of the tests.
    cacheDir: join(cache, "node_modules", ".vite"),
    plugins: [
      react(),
      {
        name: "as-in-a-sandbox",
        enforce: "post",
        transform: (code) => code.replace(`_jsxFileName = "${root}`, `_jsxFileName = "/workspace/`),
      },
    ],
    server: { host: "127.0.0.1", port: 0, fs: { strict: false } },
  });
  await vite.listen();
  return {
    port: (vite.httpServer?.address() as AddressInfo).port,
    async close() {
      await vite.close();
      await rm(cache, { recursive: true, force: true });
    },
  };
}
