import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { recordingSchema } from "@artisan/runner";
import { anthropicKey } from "@artisan/sandbox";
import { expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { PretendApi, runs, says } from "../../../packages/runner/test/pretend-api.ts";
import { docker } from "../../../packages/sandbox/test/docker.ts";
import { tryAgent } from "../dev/try-agent-runs.ts";
import { createOrigin } from "./origin.ts";

// Everything that a real run uses, but for the model and GitHub: the workflow, the database, the
// agent in its sandbox, the egress proxy, and the code that goes in and out.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 400_000 });
const database = useDatabase();
const KEY = "not-real-0123456789abcdef";

it("fixes a bug, and ends another run at its limit", async () => {
  const image = fileURLToPath(new URL("../../../packages/runner/image", import.meta.url));
  await docker("build", "--quiet", "--tag", "artisan-agent", image);
  const origin = await createOrigin({
    "total.txt": "wrong\n",
    "check.sh": "grep right total.txt\n",
  });
  const api = await PretendApi.start();
  const folder = await mkdtemp(join(tmpdir(), "trial-results-"));
  const said: string[] = [];
  try {
    api.answers = [
      [says("I will fix the total."), runs("t1", "echo right > total.txt && sh check.sh")],
      [says("The total is right now.")],
      ...Array.from({ length: 10 }, (_, i) => [runs(`more${String(i)}`, "true")]),
    ];
    const issue = { title: "The total is wrong", text: "It should say right." };
    const results = await tryAgent(
      [
        { name: "fix", issue, limitMicroUsd: 100_000 },
        { name: "limit", issue, limitMicroUsd: 50_000 },
      ],
      {
        ...{ databaseUrl: database.url, folder, model: "claude-haiku-5-5", image: "artisan-agent" },
        repo: {
          ...{ owner: "acme", name: "trial", defaultBranch: "main" },
          ...{ checkCommand: "sh check.sh", allowedHosts: [] },
        },
        ...{ url: origin.url, credential: anthropicKey(KEY), outside: api.outside },
        monthMicroUsd: 1_000_000,
        say: (line) => {
          said.push(line);
          if (line.startsWith("\nlimit"))
            api.usage = { input_tokens: 10_000, output_tokens: 16_000 };
        },
      },
    );

    expect(results[0]).toMatchObject({ status: "pull_request_open", private: [] });
    expect(results[0]?.attempts).toEqual([
      {
        ...{ outcome: "completed", requests: 2, microUsd: 300 },
        tokens: { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    expect(await readFile(join(folder, "fix.diff"), "utf8")).toContain("-wrong\n+right\n");
    const text = await readFile(join(folder, "fix.json"), "utf8");
    const recording = recordingSchema.parse(JSON.parse(text));
    expect(recording.run.filter(({ type }) => type === "file.changed")).toMatchObject([
      { payload: { path: "total.txt", change: "modified" } },
    ]);
    expect(text).not.toContain(KEY);
    expect(said.join("\n")).toContain("$0.0003 for 2 requests");

    const [, limit] = results;
    expect(limit).toMatchObject({ status: "paused", private: [] });
    expect(limit?.why).toContain("run_limit");
    expect(limit?.attempts).toMatchObject([{ outcome: "limit_reached" }]);
    expect(limit?.attempts[0]?.microUsd).toBeLessThanOrEqual(50_000);
    expect(limit?.attempts[0]?.microUsd).toBeGreaterThan(30_000);
  } catch (error) {
    console.error(said.join("\n"));
    throw error;
  } finally {
    api.close();
    await origin.remove();
    await rm(folder, { recursive: true });
  }
});
