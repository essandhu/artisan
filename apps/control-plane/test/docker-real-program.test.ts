import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { hasHeldSecretInLong, holdSecrets, type BriefDraft, type NewRepo } from "@artisan/core";
import { recordingSchema } from "@artisan/runner";
import { anthropicKey, DockerSandboxProvider } from "@artisan/sandbox";
import { beforeAll, expect, it, vi } from "vitest";

import { useEmptyDatabase } from "../../../packages/db/test/test-database.ts";
import { PretendApi, runs, says } from "../../../packages/runner/test/pretend-api.ts";
import { docker, TEST_IMAGE } from "../../../packages/sandbox/test/docker.ts";
import { searchForKeys } from "../dev/key-search.ts";
import { endingAfter, setUp, startReal, type RealOptions } from "../dev/real-program.ts";
import { pretendGitHub } from "./github.ts";
import { createOrigin } from "./origin.ts";
import { useRuns } from "./runs.ts";

// Everything that `pnpm dev:real` uses, but for the model and GitHub.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 400_000 });
const database = useEmptyDatabase();
const KEY = "not-real-0123456789abcdef";
const IMAGE = "artisan-agent";

beforeAll(async () => {
  const image = fileURLToPath(new URL("../../../packages/runner/image", import.meta.url));
  await docker("build", "--quiet", "--tag", IMAGE, image);
});

const DRAFT: BriefDraft = {
  title: "Correct the total",
  goal: { text: "The total says right.", source: "", quote: "" },
  ...{ constraints: [], criteria: [], references: [], questions: [] },
};
const REPO: NewRepo = {
  ...{ owner: "acme", name: "app" },
  settings: {
    ...{ defaultBranch: "main", checkCommand: "sh check.sh", preview: null, allowedHosts: [] },
    lookups: { sites: [], isWholeWeb: false, perAttempt: 0 },
  },
};

it("turns an issue into a pull request, and finds no key where the agent works", async () => {
  const origin = await createOrigin({
    "total.txt": "wrong\n",
    "check.sh": "grep right total.txt\n",
  });
  await origin.git("config", "http.receivepack", "true");
  const served = await origin.serve();
  const github = await pretendGitHub(
    async (branch) =>
      (await origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`)) ||
      undefined,
  );
  github.issues.set("/issues/1", {
    ...{ title: "The total is wrong", body: "It should say right.", comments: 0 },
    user: { login: "dana" },
  });
  const api = await PretendApi.start();
  const folder = await mkdtemp(join(tmpdir(), "real-program-"));
  const said: string[] = [];
  const first = { repo: REPO, monthMicroUsd: 2_000_000 };
  // As with a sign-in, where the token is not known until someone asks for it.
  const credential = { ...anthropicKey(KEY), value: () => Promise.resolve(KEY) };
  const options: RealOptions = {
    ...{ databaseUrl: database.url, image: IMAGE, model: "claude-haiku-5-5" },
    ...{ credential, outside: api.outside },
    github: { id: "Iv1.app", privateKey: github.privateKey, apiUrl: github.url },
    url: () => served.url,
    ...{ ...first, checkHosts: [], lookEveryMs: 50 },
    ...{ copies: join(folder, "copies"), results: join(folder, "results") },
    ...{ port: 0, web: "http://localhost:3000" },
    say: (line) => said.push(line),
  };
  const program = await startReal(options);
  let isClosed = false;
  try {
    // Else a search before the first request would not find it, and say that it is not there.
    expect(await hasHeldSecretInLong(KEY)).toBe(true);
    api.answers = [
      [says(JSON.stringify(DRAFT))],
      [runs("t1", "echo right > total.txt")],
      // It is done long before its sandbox is searched, as real ones can be.
      [says("The total is right now.")],
    ];
    const post = async (path: string, body: object) => {
      const headers = { "content-type": "application/json", "idempotency-key": randomUUID() };
      const sent = { method: "POST", headers, body: JSON.stringify(body) };
      const answer = await fetch(`${program.url}${path}`, sent);
      expect(answer.ok).toBe(true);
      return answer.status === 204 ? {} : ((await answer.json()) as { runId?: string });
    };
    const limits = { microUsd: 400_000, minutes: 30, sandboxes: 8 };
    const inputs = [{ kind: "github-issue", repo: "acme/app", number: 1 }];
    const { runId = "" } = await post("/runs", { repoId: "acme/app", inputs, limits });
    const { untilStatus, until } = useRuns(database.pool, () => program.plane);
    await untilStatus(runId, "awaiting_approval");
    await post(`/runs/${runId}/approve`, { briefVersion: 1, limits });
    await until("the run ends", () => Promise.resolve(github.pulls.length > 0), 90_000);

    expect(github.pulls).toMatchObject([{ title: DRAFT.title, base: { ref: "main" } }]);
    const sha = github.pulls[0]?.head.sha ?? "";
    expect(await origin.git("show", `${sha}:total.txt`)).toBe("right");
    expect(api.keys.length).toBeGreaterThan(2);
    expect(new Set(api.keys)).toEqual(new Set([KEY]));

    const file = (name: string) => join(folder, "results", `${runId}${name}`);
    await until("it is saved", () => Promise.resolve(said.some((l) => l.includes("Ended as"))));
    const text = await readFile(file(".json"), "utf8");
    expect(recordingSchema.parse(JSON.parse(text)).title).toBe(DRAFT.title);
    expect(text).not.toContain(KEY);
    expect(JSON.parse(await readFile(file(".keys.json"), "utf8"))).toMatchObject([
      { attemptId: "attempt-1", isComplete: true, found: [] },
    ]);
    expect(said.join("\n")).toContain("None of the real keys");

    // Starting again keeps what a person has changed since.
    expect((await program.plane.readMonth()).limitMicroUsd).toBe(2_000_000);
    await post("/month-limit", { microUsd: 3_000_000 });
    const { version, settings } = await program.plane.readRepo("acme/app");
    await post("/repos/acme%2Fapp", { version, settings: { ...settings, checkCommand: "true" } });
    await setUp(program.plane, first);
    expect((await program.plane.readMonth()).limitMicroUsd).toBe(3_000_000);
    expect((await program.plane.readRepo("acme/app")).settings.checkCommand).toBe("true");

    // A second program would do every step of a run twice.
    await expect(startReal(options)).rejects.toThrow("already running");

    // What comes to rest as the program closes is saved too.
    api.answers = [[says(JSON.stringify(DRAFT))]];
    const other = await post("/runs", { repoId: "acme/app", inputs, limits });
    await untilStatus(other.runId ?? "", "awaiting_approval");
    await post(`/runs/${other.runId ?? ""}/stop`, {});
    // This one closes because another program takes over the database.
    const another = await database.pool.connect();
    const taking = another.query("select pg_advisory_lock(hashtext('artisan real program'))");
    await until("it waits for the lock", async () => {
      const { rows } = await database.pool.query("select from pg_locks where not granted");
      return rows.length > 0;
    });
    await database.pool.query(
      `select pg_terminate_backend(pid) from pg_locks
       where locktype = 'advisory' and granted and objid = hashtext('artisan real program')::oid
         and database = (select oid from pg_database where datname = current_database())`,
    );
    await taking;
    await program.closed;
    another.release(true);
    isClosed = true;
    const result = join(folder, "results", `${other.runId ?? ""}.result.json`);
    expect(JSON.parse(await readFile(result, "utf8"))).toMatchObject({ status: "stopped" });
  } catch (error) {
    console.error(said.join("\n"));
    throw error;
  } finally {
    if (!isClosed) await program.close();
    for (const server of [api, github, served]) server.close();
    await origin.remove();
    await rm(folder, { recursive: true });
  }
});

it("lets nothing in a sandbox out while it is searched, and then ends it", async () => {
  const provider = new DockerSandboxProvider();
  const ref = await provider.create({
    source: { kind: "image", name: TEST_IMAGE },
    resources: { cpus: 1, memoryGb: 1 },
    network: { allowedHosts: ["example.com"], injectedCredentials: [] },
    ...{ maxMinutes: 5, idempotencyKey: randomUUID() },
  });
  // As an agent would that goes on after it was told to stop. The proxy refuses this address.
  const ask = `require("http").request({ port: 3128, method: "CONNECT", path: "other.example:443" })
    .on("connect", ({ statusCode }) => { console.log(statusCode); process.exit(); })
    .on("error", ({ code }) => console.log(code)).end()`;
  const answer = () => docker("exec", "--user=1000", ref.id, "timeout", "5", "node", "-e", ask);
  let isSearched = false;
  try {
    expect(await answer()).toBe("403");
    const sandboxes = endingAfter(provider, async () => {
      await expect.poll(answer, { timeout: 20_000 }).toBe("ECONNREFUSED");
      isSearched = true;
    });
    await sandboxes.destroy(ref);
    expect(isSearched).toBe(true);
    await expect(docker("inspect", ref.id)).rejects.toThrow();
  } finally {
    await provider.destroy(ref);
  }
});

it("finds a key in each place where a sandbox could have one", async () => {
  const sandboxes = new DockerSandboxProvider();
  // Docker keeps this on the sandbox, and it only counts as a key at the end.
  const known = `known-${randomUUID()}`;
  const sandbox = await sandboxes.create({
    source: { kind: "image", name: TEST_IMAGE },
    resources: { cpus: 1, memoryGb: 1 },
    network: { allowedHosts: [`${known}.example.com`], injectedCredentials: [] },
    ...{ maxMinutes: 5, idempotencyKey: randomUUID() },
  });
  const held = `held-${randomUUID()}`;
  holdSecrets([held]);
  try {
    expect(await searchForKeys(sandbox.id)).toMatchObject({ isComplete: true, found: [] });
    // As part of an address, which is another form of the same key.
    const content = Buffer.from(`https://${Buffer.from(held).toString("base64")}@example.com`);
    await sandboxes.writeFiles(sandbox, [{ path: "config", content }]);
    expect(await searchForKeys(sandbox.id)).toMatchObject({ isComplete: true, found: ["files"] });

    await sandboxes.exec(sandbox, {
      ...{ idempotencyKey: "env", argv: ["sleep", "60"], maxSeconds: 60 },
      env: { TOKEN: held },
    });
    expect(await searchForKeys(sandbox.id)).toMatchObject({ found: ["processes", "files"] });

    // An agent could make a file that never ends, and hold up everything else.
    const endless = ["sh", "-c", "rm config && truncate -s 1T endless"];
    await sandboxes.exec(sandbox, { idempotencyKey: "fill", argv: endless, maxSeconds: 60 });
    await expect
      .poll(async () => docker("exec", sandbox.id, "ls", "/workspace"))
      .toContain("endless");
    const began = performance.now();
    expect(await searchForKeys(sandbox.id, undefined, 3)).toMatchObject({ isComplete: false });
    expect(await searchForKeys(sandbox.id, AbortSignal.timeout(500))).toMatchObject({
      isComplete: false,
    });
    expect(performance.now() - began).toBeLessThan(20_000);

    holdSecrets([known]);
    const { found } = await searchForKeys(sandbox.id, undefined, 3);
    expect(found).toContain("docker");
  } finally {
    await sandboxes.destroy(sandbox);
  }
  // Nothing was found there, but nothing was searched either.
  expect(await searchForKeys(sandbox.id)).toMatchObject({ isComplete: false });
});
