import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { anthropicKey } from "@artisan/sandbox";
import { beforeAll, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { PretendApi, runs, says, type Part } from "../../../packages/runner/test/pretend-api.ts";
import { docker } from "../../../packages/sandbox/test/docker.ts";
import { compare, type Comparison } from "../dev/compare-runs.ts";
import { beTheOnlyOne } from "../dev/only-one.ts";
import { createOrigin } from "./origin.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 400_000 });
const database = useDatabase();
const PAGE = "https://docs.example.com/total";

beforeAll(async () => {
  const image = fileURLToPath(new URL("../../../packages/runner/image", import.meta.url));
  await docker("build", "--quiet", "--tag", "artisan-agent", image);
});

const asks = (id: string): Part => ({
  ...{ type: "tool_use", id, name: "mcp__artisan__look_up" },
  input: { question: "What is the right total?" },
});
const fixes = (id: string) => runs(id, "echo right > total.txt");
/**
 * What the API says to the reader. A search costs $0.01, and a million tokens $0.10, or $0.50 if the
 * prompt is long.
 */
const finds = (input_tokens: number) => ({
  found: [
    {
      ...{ type: "web_search_tool_result", tool_use_id: "s1" },
      content: [{ type: "web_search_result", url: PAGE, title: "Totals" }],
    },
    {
      ...{ type: "text", text: "It is right." },
      citations: [{ type: "web_search_result_location", url: PAGE }],
    },
  ],
  usage: { input_tokens, output_tokens: 0, server_tool_use: { web_search_requests: 1 } },
});

it("compares runs with and without lookup, goes on where it was, and stops after a dear lookup", async () => {
  const origin = await createOrigin({
    "total.txt": "wrong\n",
    "check.sh": "grep right total.txt\n",
  });
  const api = await PretendApi.start();
  const folder = await mkdtemp(join(tmpdir(), "compare-"));
  const file = join(folder, "comparison.json");
  const said: string[] = [];
  let hasOld: boolean | undefined;
  const run = (name: string, hasLookup: boolean) => ({
    ...{ name, issue: 1, hasLookup, runId: null, result: null },
  });
  const earlier = {
    ...{ hasPassed: false, why: "run_limit", check: null },
    ...{ agentMicroUsd: 1, requests: 1, workedMs: 1, lookups: [] },
  };
  // One was done before.
  const before: Comparison = {
    commit: origin.first,
    issues: [{ number: 1, title: "The total is wrong", text: "It should say right." }],
    runs: [
      { ...run("a", false), result: earlier },
      ...[run("b", true), run("c", false), run("d", true), run("e", false)],
    ],
  };
  await writeFile(file, JSON.stringify(before));
  // From a try that did not count.
  await writeFile(join(folder, "b.diff"), "old");
  // Main moves on, and the runs that are left still start from the same code as the first.
  await origin.commit({ "total.txt": "newer\n" });
  const options = {
    ...{ databaseUrl: database.url, folder, model: "claude-haiku-5-5", image: "artisan-agent" },
    repo: {
      ...{ owner: "acme", name: "trial", defaultBranch: "main" },
      ...{ checkCommand: "sh check.sh", allowedHosts: [] },
    },
    ...{
      url: origin.url,
      credential: anthropicKey("not-real-0123456789abcdef"),
      outside: api.outside,
    },
    ...{ totalMicroUsd: 2_000_000, limitMicroUsd: 400_000, lookupSites: ["docs.example.com"] },
    readStart: () => Promise.reject(new Error("This is known already")),
    say: (line: string) => {
      said.push(line);
      if (line.startsWith("\nb:")) hasOld = existsSync(join(folder, "b.diff"));
    },
  };
  try {
    api.answers = [
      ...[[asks("b1")], finds(20_000), [fixes("b2")], [says("Done.")]],
      ...[[fixes("c1")], [says("Done.")]],
      // This one costs $0.21, and then the agent asks again.
      ...[[asks("d1")], finds(400_000), [asks("d2")], [fixes("d3")], [says("Done.")]],
    ];
    const other = await beTheOnlyOne(database.url, () => undefined);
    await expect(compare(options)).rejects.toThrow("already running");
    await other.end();

    const { runs: done } = await compare(options);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ runs: done });

    const passed = { hasPassed: true, why: null, check: "passed" };
    const question = "What is the right total?";
    expect(done.map(({ result }) => result)).toMatchObject([
      earlier,
      {
        ...passed,
        ...{ requests: 3, agentMicroUsd: 450 },
        lookups: [{ question, outcome: "answered", microUsd: 12_000 }],
      },
      { ...passed, requests: 2, agentMicroUsd: 300, lookups: [] },
      {
        ...passed,
        lookups: [
          { question, outcome: "answered", microUsd: 210_000 },
          { question, outcome: "failed", microUsd: 0 },
        ],
      },
      // Not started, because of what the lookup before it cost.
      null,
    ]);
    expect(done[1]?.result?.workedMs).toBeGreaterThan(0);
    expect(api.answers).toHaveLength(0);
    expect(hasOld).toBe(false);
    expect(said.join("\n")).toContain("Stopping here");
    // Agents made 9 requests of $0.00015 each, and the lookups cost $0.012 and $0.21.
    expect(said.at(-1)).toMatch(/\$0\.223\d of \$2\.0000/);
    expect(await readFile(join(folder, "b.diff"), "utf8")).toContain("-wrong\n+right\n");

    // Only the agents that may look things up are told that they can.
    const canAsk = api.requests.map(({ tools }) => JSON.stringify(tools ?? []).includes("look_up"));
    expect(canAsk.filter(Boolean)).toHaveLength(3 + 4);
    expect(canAsk.slice(4, 6)).toEqual([false, false]);

    // Starting it again spends nothing more either. A result that a crash kept from being saved is
    // found again.
    const saved = (content: object) => writeFile(file, JSON.stringify({ ...before, ...content }));
    await saved({ runs: done.map((run) => (run.name === "b" ? { ...run, result: null } : run)) });
    expect(await compare(options)).toEqual({ ...before, runs: done });
    expect(said.at(-2)).toContain("nothing more is spent");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...before, runs: done });
    // Nor does it after a program that was killed while a lookup was open.
    const { rowCount } = await database.pool.query(
      `update model_request set ended_at = null, micro_usd = null, tokens = null
       where starts_with(id, 'lookup-') and micro_usd > 150000`,
    );
    expect(rowCount).toBe(1);
    expect(await compare(options)).toEqual({ ...before, runs: done });
    expect(said.at(-2)).toContain("nothing more is spent");

    // Nor when too little is left, and what was paid for is still returned.
    await database.pool.query("delete from model_request where starts_with(id, 'lookup-')");
    const { runs: kept } = await compare({ ...options, totalMicroUsd: 400_000 });
    expect(kept).toEqual(done);
    expect(said.at(-2)).toContain("another run needs $0.4000");
    expect(api.requests).toHaveLength(11);
  } catch (error) {
    console.error(said.join("\n"));
    throw error;
  } finally {
    api.close();
    await origin.remove();
    await rm(folder, { recursive: true });
  }
});
