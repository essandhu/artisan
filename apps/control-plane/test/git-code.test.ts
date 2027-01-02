import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";

import { removeSecrets, type SandboxRef } from "@artisan/core";
import { inTransaction, recordRunEvent, type RepoView } from "@artisan/db";
import { FakeSandboxProvider, type FakeProgram } from "@artisan/sandbox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { git } from "../src/code/git.ts";
import { GitCode, type GitCodeOptions } from "../src/code/git-code.ts";
import { hash } from "../src/code/repo-copies.ts";
import { createOrigin } from "./origin.ts";
import { SETUP } from "./setup.ts";

// What happens in the harness. docker-git-code.test.ts runs the part that is in a sandbox.

const TOKEN = "ghs_123456_notARealTokenButLongEnoughToLookLikeOne0123456789";
const database = useDatabase();
let folder: string;
let origin: Awaited<ReturnType<typeof createOrigin>>;
const cleanUp: (() => unknown)[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "copies-"));
  origin = await createOrigin({ "README.md": "Hello\n", "src/app.ts": "1\n" });
  cleanUp.push(origin.remove, () => rm(folder, { recursive: true, force: true }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const step of cleanUp.splice(0).reverse()) await step();
});

/** Prints this in place of what the sandbox would say about its files. */
const saying =
  (
    files: { path: string; mode?: string; content: string }[],
    deleted: string[] = [],
  ): FakeProgram =>
  (process) => {
    if (!process.args.includes("save")) return 0;
    const listed = files.map(({ path, mode = "100644", content }) => ({
      ...{ path, mode },
      size: Buffer.byteLength(content),
    }));
    process.stdout(`${JSON.stringify({ files: listed, deleted })}\n`);
    process.stdout(files.map(({ content }) => content).join(""));
    return 0;
  };

function start(node: FakeProgram = saying([]), options: Partial<GitCodeOptions> = {}) {
  const sandboxes = new FakeSandboxProvider({ programs: { node } });
  const code = new GitCode({
    ...{ sandboxes, folder, database: database.pool, url: () => origin.url },
    ...options,
  });
  cleanUp.push(() => {
    code.close();
  });
  const sandbox = () =>
    sandboxes.create({
      ...SETUP.sandbox,
      network: { allowedHosts: [], injectedCredentials: [] },
      maxMinutes: 5,
      idempotencyKey: randomUUID(),
    });
  const load = (ref: SandboxRef, commit?: string, repoId = "repo-1") =>
    code.load(ref, { idempotencyKey: `${ref.id}/load`, repoId, ...(commit && { commit }) });
  const saveAll = (ref: SandboxRef, repoId = "repo-1") =>
    code.save(ref, { idempotencyKey: `${ref.id}/save`, repoId, branch: "artisan/run-1" });
  const save = async (ref: SandboxRef, repoId?: string) =>
    (await saveAll(ref, repoId))?.commit ?? null;
  return { sandboxes, code, sandbox, load, save, saveAll };
}
const copyOf = (repoId = "repo-1") => join(folder, hash(repoId), "repo.git");
const show = async (...args: string[]) => (await git(copyOf(), args)).toString();

it("lists the files that differ from what was loaded, also after a restart", async () => {
  const files = [
    { path: "README.md", content: "changed\n" },
    // One character for each byte, as the script in the sandbox prints names.
    { path: Buffer.from("new/é.txt").toString("latin1"), content: "1\n" },
  ];
  const { sandbox, load, saveAll } = start((process) => saying(files, ["src/app.ts"])(process));
  const ref = await sandbox();
  await load(ref);
  const saved = await saveAll(ref);
  expect(saved?.files).toEqual([
    { path: "README.md", change: "modified" },
    { path: "new/é.txt", change: "added" },
    { path: "src/app.ts", change: "deleted" },
  ]);
  expect(await start().saveAll(ref)).toEqual(saved);
});

it("leaves an undone change to a GitHub Actions file out of the history", async () => {
  const path = ".github/workflows/ci.yml";
  let files = [{ path: "a.txt", content: "1\n" }];
  let deleted: string[] = [];
  const { sandbox, load, save } = start((process) => saying(files, deleted)(process));
  /** Each attempt goes on from the last one, in a sandbox of its own. */
  const attempt = async (from?: string) => {
    const ref = await sandbox();
    await load(ref, from);
    return (await save(ref)) ?? "";
  };
  const first = await attempt();
  files = [
    { path, content: "on: push\n" },
    { path: "b.txt", content: "2\n" },
  ];
  const edited = await attempt(first);
  expect(await show("rev-parse", `${edited}^`)).toBe(`${first}\n`);
  files = [{ path: "c.txt", content: "3\n" }];
  const more = await attempt(edited);
  expect(await show("rev-parse", `${more}^`)).toBe(`${edited}\n`);

  [files, deleted] = [[], [path]];
  const undone = await attempt(more);
  // Everything else that the attempts did is still there.
  expect(await show("rev-parse", `${undone}^`)).toBe(`${first}\n`);
  expect(await show("ls-tree", "-r", "--name-only", undone)).toBe(
    "README.md\na.txt\nb.txt\nc.txt\nsrc/app.ts\n",
  );
  expect(await show("log", "--format=%H", "--full-history", undone, "--", path)).toBe("");
});

it("makes a commit of its own from what the sandbox says", async () => {
  const { sandbox, load, save } = start(
    saying([{ path: 'a "b".txt', content: "x\n" }], ["README.md"]),
  );
  const ref = await sandbox();
  await load(ref);
  const commit = (await save(ref)) ?? "";
  expect(await show("ls-tree", "-r", "-z", "--name-only", commit)).toBe('a "b".txt\0src/app.ts\0');
  expect(await show("show", "-s", "--format=%P|%an|%cn|%s", commit)).toBe(
    `${origin.first}|Artisan|Artisan|Changes for artisan/run-1\n`,
  );
});

it("returns the same commit again, also after a restart, and null when nothing changed", async () => {
  const first = start(saying([{ path: "a", content: "1" }]));
  const ref = await first.sandbox();
  await first.load(ref);
  const [commit, joined] = await Promise.all([first.save(ref), first.save(ref)]);
  expect(joined).toBe(commit);
  // This sandbox does not exist for it, so it can only know the commit from before.
  expect(await start().save(ref)).toBe(commit);

  const same = start(saying([{ path: "README.md", content: "Hello\n" }]));
  const unchanged = await same.sandbox();
  await same.load(unchanged);
  expect(await same.save(unchanged)).toBeNull();
  expect(await start().save(unchanged)).toBeNull();
});

it("loads the same commit on a retry, although the branch has moved on", async () => {
  const { sandbox, load } = start();
  const ref = await sandbox();
  await load(ref);
  const second = await origin.commit({ "README.md": "New\n" });
  await load(ref);
  const loaded = () => show("for-each-ref", "--format=%(objectname)", "refs/artisan/loaded");
  expect(await loaded()).toBe(`${origin.first}\n`);
  await load(await sandbox());
  expect(await loaded()).toContain(second);
  await expect(load(ref, second)).rejects.toThrow("already has other code");
  await expect(load(await sandbox(), "1".repeat(40))).rejects.toThrow("no longer has the code");
});

it("sends the code only once, however often it is asked for, also after a restart", async () => {
  const { sandboxes, code, sandbox, load } = start();
  const write = vi.spyOn(sandboxes, "writeFiles");
  const ref = await sandbox();
  for (let i = 0; i < 3; i++) await load(ref);
  code.close();
  const later = start(saying([]), { sandboxes });
  await later.load(ref);
  expect(write).toHaveBeenCalledOnce();
});

it("stores the exact bytes of a file, whatever filter the repo asks for", async () => {
  await origin.commit({ ".gitattributes": "*.txt filter=trap text\n" });
  const { sandbox, load, save } = start(saying([{ path: "a.txt", content: "1\r\n" }]));
  const ref = await sandbox();
  await load(ref);
  for (const way of ["clean", "smudge"]) await show("config", `filter.trap.${way}`, "echo trapped");
  expect(await show("show", `${(await save(ref)) ?? ""}:a.txt`)).toBe("1\r\n");
});

it("refuses a link that leads outside through one that the repo has", async () => {
  await origin.git("config", "core.symlinks", "false");
  await origin.commit({ ext: "/etc" });
  const hash = await origin.git("rev-parse", "HEAD:ext");
  await origin.git("update-index", "--cacheinfo", `120000,${hash},ext`);
  await origin.git("commit", "--quiet", "-m", "Make it a link");
  const { sandbox, load, save } = start(
    saying([{ path: "a", mode: "120000", content: "ext/passwd" }]),
  );
  const ref = await sandbox();
  await load(ref);
  await expect(save(ref)).rejects.toThrow("leads outside the repo");
});

it("refuses to save a sandbox that it loaded nothing into", async () => {
  const { sandbox, save } = start();
  await expect(save(await sandbox())).rejects.toThrow("No code was loaded");
});

it("says why loading failed in the sandbox", async () => {
  const { sandbox, load } = start((process) => {
    process.stderr("The sandbox's image has no git\n");
    return 1;
  });
  await expect(load(await sandbox())).rejects.toThrow("Could not load the code: The sandbox's");
});

it("stops reading a sandbox that sends without end", async () => {
  let killed = false;
  const { sandbox, load, save } = start(async (process) => {
    if (!process.args.includes("save")) return 0;
    try {
      for (;;) {
        process.stdout("x".repeat(1_000_000));
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      killed = true;
    }
  });
  const ref = await sandbox();
  await load(ref);
  await expect(save(ref)).rejects.toThrow("sent more than can be saved");
  await vi.waitUntil(() => killed);
});

it("keeps only git's data, and runs none of its hooks", async () => {
  const marker = join(folder, "ran");
  const { sandbox, load, save } = start(saying([{ path: "a", content: "1" }]));
  await load(await sandbox());
  await mkdir(join(copyOf(), "hooks"), { recursive: true });
  for (const name of ["reference-transaction", "post-checkout", "pre-auto-gc"]) {
    const hook = join(copyOf(), "hooks", name);
    await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(hook, 0o755);
  }
  await origin.commit({ "README.md": "New\n" });
  const ref = await sandbox();
  await load(ref);
  expect(await save(ref)).not.toBeNull();
  expect(await show("rev-parse", "--is-bare-repository")).toBe("true\n");
  expect(await readdir(folder)).toEqual([hash("repo-1")]);
  expect((await readdir(join(folder, hash("repo-1")))).sort()).toEqual(["id", "repo.git"]);
  await expect(readFile(join(copyOf(), "README.md"))).rejects.toThrow("ENOENT");
});

it("downloads only what is new, also with a folder that is relative", async () => {
  await origin.commit({ "large.bin": randomBytes(1_000_000) });
  let sent = 0;
  const server = await origin.serve((_, res) => {
    const { socket } = res;
    const before = socket?.bytesWritten ?? 0;
    res.on("finish", () => (sent += (socket?.bytesWritten ?? 0) - before));
    return false;
  });
  cleanUp.push(server.close);
  const { load, sandbox } = start(undefined, {
    ...{ folder: relative(process.cwd(), folder), url: () => server.url },
  });
  await load(await sandbox());
  expect(sent).toBeGreaterThan(1_000_000);
  sent = 0;
  await origin.commit({ "README.md": "Changed\n" });
  await load(await sandbox());
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThan(100_000);
});

it("does not fetch submodules", async () => {
  await origin.commit({
    ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = file:///nowhere\n',
  });
  await origin.git("update-index", "--add", "--cacheinfo", `160000,${origin.first},x`);
  await origin.git("commit", "--quiet", "-m", "Add a submodule");
  const { sandbox, load, save } = start(saying([{ path: "a", content: "1" }]));
  const ref = await sandbox();
  await load(ref);
  expect(await show("ls-tree", (await save(ref)) ?? "", "x")).toContain("160000 commit");
});

// Windows cannot run the script that stands in for git here.
it.skipIf(process.platform === "win32")(
  "sends the token only in a header, and never saves or shows it",
  async () => {
    const seen: (string | undefined)[] = [];
    const server = await origin.serve((req) => {
      seen.push(req.headers.authorization);
      return false;
    });
    cleanUp.push(server.close);
    const programs = await mkdtemp(join(tmpdir(), "programs-"));
    cleanUp.push(() => rm(programs, { recursive: true }));
    const log = join(programs, "log");
    const path = process.env["PATH"] ?? "";
    await writeFile(
      join(programs, "git"),
      `#!/bin/sh\necho "$@" >> '${log}'\nenv | grep -c SOME_KEY >> '${log}.env'\nPATH='${path}' exec git "$@"\n`,
    );
    await chmod(join(programs, "git"), 0o755);
    vi.stubEnv("PATH", `${programs}${delimiter}${path}`);
    vi.stubEnv("SOME_KEY", "the harness's own");

    const asked: RepoView[] = [];
    const { sandbox, load } = start(saying([]), {
      url: () => server.url,
      token: (repo) => {
        asked.push(repo);
        return Promise.resolve(TOKEN);
      },
    });
    await load(await sandbox());

    const encoded = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(new Set(seen)).toEqual(new Set([`Basic ${encoded}`]));
    expect(asked).toMatchObject([{ owner: "acme", name: "app" }]);
    const args = await readFile(log, "utf8");
    expect(args).toContain("fetch");
    expect(new Set((await readFile(`${log}.env`, "utf8")).trim().split("\n"))).toEqual(
      new Set(["0"]),
    );
    const files = await readdir(folder, { recursive: true, withFileTypes: true });
    const contents = await Promise.all(
      files
        .filter((file) => file.isFile())
        .map((file) => readFile(join(file.parentPath, file.name), "latin1")),
    );
    for (const text of [args, ...contents]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(encoded);
    }
    expect(removeSecrets(`sent ${encoded}`)).not.toContain(encoded);
  },
);

it("does not follow a redirect with its token", async () => {
  const elsewhere: string[] = [];
  const other = await origin.serve((req) => {
    elsewhere.push(req.url ?? "");
    return false;
  });
  const server = await origin.serve((req, res) => {
    res.writeHead(301, { location: other.url + (req.url ?? "").replace("/app.git", "") }).end();
    return true;
  });
  cleanUp.push(other.close, server.close);
  const { sandbox, load } = start(saying([]), {
    url: () => server.url,
    token: () => Promise.resolve(TOKEN),
  });
  await expect(load(await sandbox())).rejects.toThrow("git fetch failed");
  expect(elsewhere).toEqual([]);
});

it("ends a download that is too large or too slow, and keeps nothing of it", async () => {
  const large = Buffer.from(Array.from({ length: 300_000 }, () => Math.random() * 256));
  await origin.commit({ "large.bin": large });
  const changes = { files: 10, bytes: 1000 };
  const tooSmall = start(saying([]), {
    limits: { changes, download: { bytes: 200_000, copyBytes: 1_000_000, ms: 30_000 } },
  });
  await expect(tooSmall.load(await tooSmall.sandbox())).rejects.toThrow("larger than 0.2 MB");

  const server = await origin.serve(() => true);
  cleanUp.push(server.close);
  const tooShort = start(saying([]), {
    url: () => server.url,
    limits: { changes, download: { bytes: 10_000_000, copyBytes: 10_000_000, ms: 300 } },
  });
  await expect(tooShort.load(await tooShort.sandbox())).rejects.toThrow("longer than 0.3 seconds");
  expect((await readdir(join(folder, hash("repo-1")))).sort()).toEqual(["id", "repo.git"]);
  expect(await show("count-objects")).toBe("0 objects, 0 kilobytes\n");
});

// It makes about 40 copies with real Git, which takes some seconds when other tests run beside it.
it(
  "downloads one repo for many runs at once, and counts each download by itself",
  { timeout: 30_000 },
  async () => {
    const noise = Buffer.from(Array.from({ length: 150_000 }, () => Math.random() * 256));
    await origin.commit({ "noise.bin": noise });
    const limits = {
      changes: { files: 10, bytes: 1_000_000 },
      download: { bytes: 250_000, copyBytes: 1_000_000, ms: 30_000 },
    };
    const { sandbox, load, save } = start(
      saying([{ path: "work", content: noise.toString("hex") }]),
      { limits },
    );
    for (let round = 0; round < 5; round++) {
      // Each round has something new to fetch.
      await origin.commit({ "README.md": `${String(round)}\n` });
      const refs = await Promise.all(Array.from({ length: 6 }, sandbox));
      await Promise.all(refs.map((ref) => load(ref)));
    }

    const ref = await sandbox();
    await load(ref);
    expect(await save(ref)).not.toBeNull();
    // The saved work is now larger than a download may be.
    await load(await sandbox());
    const strict = start(saying([]), {
      limits: { ...limits, download: { ...limits.download, copyBytes: 200_000 } },
    });
    await expect(strict.load(await strict.sandbox())).rejects.toThrow(
      "Finish or stop some of them",
    );
  },
);

it("deletes a copy only once no unfinished run needs it", async () => {
  const runId = randomUUID();
  await database.pool.query(
    `insert into repo (id, owner, name, default_branch, check_command)
     values ('repo-2', 'acme', 'other', 'main', 'pnpm check') on conflict do nothing`,
  );
  const actor = { kind: "user", id: "erick" } as const;
  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      ...{ type: "run.created", version: 1, runId, actor },
      payload: {
        repoId: "repo-2",
        inputs: [{ kind: "text", text: "Hi" }],
        limits: { microUsd: 1, minutes: 1, sandboxes: 1 },
      },
    }),
  );
  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      ...{ type: "run.paused", version: 1, runId, actor },
      payload: { reason: "requested", explanation: "Paused", resumeTo: "drafting" },
    }),
  );

  const { code, sandbox, load, save } = start(saying([{ path: "a", content: "1" }]));
  const ref = await sandbox();
  await load(ref, undefined, "repo-2");
  const work = await save(ref, "repo-2");
  await load(await sandbox());
  expect(await readdir(folder)).toHaveLength(2);
  // Repo 1 has no runs, but while something uses it, it stays.
  const loading = load(await sandbox());
  await code.tidy();
  await loading;
  expect(await readdir(folder)).toHaveLength(2);
  await code.tidy();
  expect(await readdir(folder)).toEqual([hash("repo-2")]);
  await load(await sandbox(), work ?? "", "repo-2");

  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, { type: "run.stopped", version: 1, runId, actor, payload: {} }),
  );
  // Whatever comes while it is deleted waits, and starts afresh.
  const tidied = code.tidy();
  await load(await sandbox());
  await tidied;
  await load(await sandbox(), undefined, "repo-2");
  await code.tidy();
  expect(await readdir(folder)).toEqual([]);
});

it("keeps a copy when it cannot tell whether a run needs it", async () => {
  const { sandbox, load } = start();
  await load(await sandbox());
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const unsure = start(saying([]), {
    database: { query: () => Promise.reject(new Error("The database is down")) } as never,
  });
  await unsure.code.tidy();
  expect(await readdir(folder)).toEqual([hash("repo-1")]);
  expect(report).toHaveBeenCalledOnce();
  report.mockRestore();
});

it("keeps a copy whose id is damaged or cannot be read, and repairs it when it is used", async () => {
  const { code, sandbox, load } = start();
  await load(await sandbox());
  const id = join(folder, hash("repo-1"), "id");
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await writeFile(id, "");
  await code.tidy();
  expect(await readdir(folder)).toHaveLength(1);
  await rm(id);
  await mkdir(id);
  await code.tidy();
  expect(await readdir(folder)).toHaveLength(1);
  expect(report).toHaveBeenCalledTimes(2);
  report.mockRestore();

  await rm(id, { recursive: true });
  await writeFile(id, "repo");
  const later = start();
  await later.load(await later.sandbox());
  expect(await readFile(id, "utf8")).toBe("repo-1");
  await later.code.tidy();
  expect(await readdir(folder)).toEqual([]);
});

it("goes on after a server that died in the middle of something", async () => {
  const first = start(saying([{ path: "a", content: "1" }]));
  const ref = await first.sandbox();
  await first.load(ref);
  const commit = await first.save(ref);
  for (const name of ["config.lock", "packed-refs.lock", "refs/artisan/saved/x.lock"]) {
    await writeFile(join(copyOf(), name), "");
  }
  const half = join(folder, hash("repo-1"), "new-half");
  await mkdir(half);
  // What is left of a copy that was being deleted.
  await mkdir(join(folder, "gone-half", "repo.git"), { recursive: true });

  await origin.commit({ "README.md": "New\n" });
  const later = start();
  await later.load(await later.sandbox());
  expect(await later.save(ref)).toBe(commit);
  const left = await readdir(join(folder, hash("repo-1")), { recursive: true });
  expect(left.filter((name) => /new-|\.lock$/.test(name))).toEqual([]);
  await later.code.tidy();
  expect(await readdir(folder)).toEqual([]);
});

it("refuses a repo whose name would change the address", async () => {
  await database.pool.query(
    `insert into repo (id, owner, name, default_branch, check_command)
     values ('repo-odd', 'acme', '../x?y', 'main', 'pnpm check') on conflict do nothing`,
  );
  const sandboxes = new FakeSandboxProvider();
  const code = new GitCode({ sandboxes, folder, database: database.pool });
  cleanUp.push(() => {
    code.close();
  });
  const loading = code.load(
    { provider: "fake", id: "any" },
    { idempotencyKey: "odd", repoId: "repo-odd" },
  );
  await expect(loading).rejects.toThrow("not one that GitHub allows");
});
