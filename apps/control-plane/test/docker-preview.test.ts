import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";

import type { CodeTransfer, PreviewState } from "@artisan/core";
import { startApi, startControlPlane, type Api, type ControlPlane } from "@artisan/control-plane";
import { DockerSandboxProvider } from "@artisan/sandbox";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { TEST_IMAGE } from "../../../packages/sandbox/test/docker.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { endless, World } from "./world.ts";

// The first test may have to download the image.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

/** Tells an open page about each edit, as a development server does. */
const APP = `
import { readFileSync, watchFile } from "node:fs";
import { createServer } from "node:http";
createServer((req, res) => {
  if (req.url !== "/edits") return res.end(readFileSync("page.html"));
  res.writeHead(200, { "content-type": "text/event-stream" }).write("data: connected\\n\\n");
  watchFile("page.html", { interval: 50 }, () => res.write("data: edited\\n\\n"));
}).listen(5173, "127.0.0.1");
`;
const file = (path: string, text: string) => ({ path, content: new TextEncoder().encode(text) });

const database = useDatabase();
const world = new World();
const sandboxes = new DockerSandboxProvider();
const code: CodeTransfer = {
  load: (sandbox) =>
    sandboxes.writeFiles(sandbox, [file("app.mjs", APP), file("page.html", "before")]),
  save: () => Promise.resolve(null),
};
let plane: ControlPlane;
let api: Api;
beforeAll(async () => {
  plane = await startControlPlane({
    ...SETUP,
    sandbox: { ...SETUP.sandbox, source: { kind: "image", name: TEST_IMAGE } },
    agentNetwork: { allowedHosts: [], injectedCredentials: [] },
    databaseUrl: database.url,
    runner: world,
    sandboxes,
    code,
    integrator: world.integrator,
    briefWriter: world.briefWriter,
    issues: world.issues,
    timing: { ...TIMING, callMs: 60_000 },
  });
  api = await startApi({ plane, userId: "erick", port: 0 });
});
afterAll(async () => {
  await api.close();
  await plane.shutdown();
});
const runs = useRuns(database.pool, () => plane);

/** Node cannot look up such a name everywhere, as browsers do. */
async function get(url: string): Promise<IncomingMessage> {
  const { host, port, pathname } = new URL(url);
  const asked = request({ host: "127.0.0.1", port, path: pathname, headers: { host } }).end();
  const [answer] = (await once(asked, "response")) as [IncomingMessage];
  return answer.setEncoding("utf8");
}
const read = async (url: string) => (await (await get(url)).toArray()).join("");

it("shows an app in a real sandbox, and its page hears of each edit", async () => {
  const runId = randomUUID();
  world.script(runId, { attempts: [endless()], speed: "normal" });
  await runs.draft(runId);
  await database.pool.query(
    "update repo set preview_command = 'node app.mjs', preview_port = 5173 where id = $1",
    [runId],
  );
  await runs.approve(runId);

  let url = "";
  const isReady = async () => {
    const response = await fetch(`${api.url}/runs/${runId}/preview`, { method: "POST" });
    const found = (await response.json()) as PreviewState;
    if (found.state === "ready") ({ url } = found);
    return found.state === "ready";
  };
  await runs.until("the app answers", isReady, 90_000);
  expect(await read(url)).toBe("before");

  let heard = "";
  (await get(`${url}edits`))
    .on("data", (text) => (heard += String(text)))
    .on("error", () => {
      heard += "ended";
    });
  await expect.poll(() => heard, { timeout: 10_000 }).toContain("connected");
  // The agent has started by now, because the code was loaded.
  await runs.until("the agent works", () => Promise.resolve(world.started.size > 0));
  await sandboxes.writeFiles(world.sandboxOf(runId), [file("page.html", "after")]);
  await expect.poll(() => heard, { timeout: 10_000 }).toContain("edited");
  expect(await read(url)).toBe("after");

  await runs.stop(runId);
  await runs.untilStatus(runId, "stopped");
  await expect.poll(async () => (await get(url)).statusCode, { timeout: 10_000 }).toBe(404);
});
