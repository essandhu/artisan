import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const web = fileURLToPath(new URL("..", import.meta.url));
export const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
export const env = {
  ...process.env,
  NODE_ENV: "production" as const,
  NEXT_TELEMETRY_DISABLED: "1",
};

/** Builds the web app once, before all the tests that open it in a browser. */
export default function setup(): void {
  const build = spawnSync(process.execPath, [next, "build"], { cwd: web, env, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`The build failed:\n${build.stdout}${build.stderr}`);
}
