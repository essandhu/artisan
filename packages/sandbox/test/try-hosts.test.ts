import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { holdSecrets } from "@artisan/core";
import { APIError, Sandbox as Vercel } from "@vercel/sandbox";
import { Sandbox as E2b, SandboxError, Secret, TimeoutError } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runApart } from "../dev/hosts/apart.ts";
import { E2B_VARIABLES, e2bNetwork, openHost as openE2b } from "../dev/hosts/e2b.ts";
import {
  SnapshotRefused,
  type TrialHost,
  type TrialSandbox,
  type TrialSpec,
} from "../dev/hosts/host.ts";
import { Notebook } from "../dev/hosts/notebook.ts";
import { report } from "../dev/hosts/report.ts";
import { StandIn } from "../dev/hosts/stand-in.ts";
import { partNames, tryHost } from "../dev/hosts/trial.ts";
import { openHost as openVercel, VERCEL_VARIABLES, vercelPolicy } from "../dev/hosts/vercel.ts";

// The limit and the clean-up keep the trial free. The trial itself is tested in
// docker-try-hosts.test.ts.

let folder: string;
beforeEach(async () => {
  vi.clearAllMocks();
  folder = await mkdtemp(join(tmpdir(), "notebook-"));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const sandbox = {
  id: "one",
  run: vi.fn<TrialSandbox["run"]>(),
  write: vi.fn<TrialSandbox["write"]>(),
  snapshot: () => Promise.resolve("snapshot-1"),
  destroy: vi.fn<TrialSandbox["destroy"]>(() => Promise.resolve({})),
};
const create = vi.fn<TrialHost["create"]>(() => Promise.resolve(sandbox));
const deleteSnapshot = vi.fn<TrialHost["deleteSnapshot"]>(() => Promise.resolve());
const cleanUp = vi.fn<TrialHost["cleanUp"]>(() => Promise.resolve(0));
const host = { name: "Any", create, deleteSnapshot, cleanUp } as unknown as TrialHost;
const open = () => Notebook.open(host, join(folder, "notes.json"), 1000);
const spec = (seconds: number): TrialSpec => ({ from: "agent", network: { allow: [] }, seconds });

it("starts no sandbox that could go over the limit, also after a crash in another one", async () => {
  const crashed = await open();
  // It never ends, as when the program stops here.
  void crashed.withSandbox("round", spec(600), () => new Promise<object>(() => undefined));
  await vi.waitFor(() => {
    expect(create).toHaveBeenCalledTimes(1);
  });

  const next = await open();
  const work = () => Promise.resolve({});
  await expect(next.withSandbox("round", spec(401), work)).rejects.toThrow(/over the limit/);
  expect(create).toHaveBeenCalledTimes(1);
  await next.withSandbox("round", spec(400), work);
  // What it did not use can be used again.
  await next.withSandbox("round", spec(399), work);
  expect(create).toHaveBeenCalledTimes(3);
});

it("ends a sandbox and deletes its snapshot when the work in it fails", async () => {
  const notebook = await open();
  const part = await notebook.part("round", () =>
    notebook.withSandbox("round", spec(60), (own) =>
      notebook.withSnapshot(own, "files", () => Promise.reject(new Error("no luck"))),
    ),
  );
  expect(part).toEqual({ error: "no luck" });
  expect(sandbox.destroy).toHaveBeenCalledOnce();
  expect(deleteSnapshot).toHaveBeenCalledWith("snapshot-1");
});

it("deletes a snapshot that an earlier trial could not delete", async () => {
  deleteSnapshot.mockRejectedValueOnce(new Error("offline"));
  const first = await open();
  await first.part("round", () =>
    first.withSnapshot(sandbox, "files", () => Promise.resolve("done")),
  );
  expect(await (await open()).cleanUp()).toBe(1);
  expect(deleteSnapshot).toHaveBeenCalledTimes(2);
});

it("counts a sandbox that was refused only for the time until nothing is left", async () => {
  const notebook = await open();
  create.mockRejectedValueOnce(new Error("no such image"));
  await notebook.part("round", () =>
    notebook.withSandbox("round", spec(900), () => Promise.resolve({})),
  );
  cleanUp.mockRejectedValueOnce(new Error("offline"));
  const said: string[] = [];
  expect(await notebook.tryCleanUp((text) => said.push(text))).toBe(false);
  expect(said.join()).toMatch(/may be left.*offline/s);
  // It may still be running.
  expect(notebook.secondsUsed()).toBe(900);

  expect(await notebook.tryCleanUp(() => undefined)).toBe(true);
  expect(notebook.secondsUsed()).toBeLessThan(60);
});

it("counts a sandbox in full when it can have run that long before the clean-up", async () => {
  const notebook = await open();
  create.mockRejectedValueOnce(new Error("connection lost"));
  await notebook.part("round", () =>
    notebook.withSandbox("round", spec(900), () => Promise.resolve({})),
  );
  vi.useFakeTimers({ now: Date.now() + 3600_000, toFake: ["Date"] });
  try {
    await (await open()).cleanUp();
    expect((await open()).secondsUsed()).toBe(900);
  } finally {
    vi.useRealTimers();
  }
});

describe("the adapters of the real services, with their libraries replaced", () => {
  beforeEach(() => {
    for (const name of [...VERCEL_VARIABLES, ...E2B_VARIABLES]) vi.stubEnv(name, "made-up");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("has Vercel end a sandbox in time and keep nothing of it", async () => {
    const make = vi.spyOn(Vercel, "create").mockResolvedValue({ name: "one" } as never);
    await openVercel().create(spec(60));
    await openVercel().create({ ...spec(90), from: { snapshot: "snapshot-1" } });
    const closed = { persistent: false, networkPolicy: { allow: {} } };
    expect(make.mock.calls).toEqual([
      [expect.objectContaining({ ...closed, timeout: 60_000 })],
      [expect.objectContaining({ ...closed, timeout: 90_000 })],
    ]);
  });

  it("deletes a sandbox on Vercel and reads what it counted, also after a snapshot has ended it", async () => {
    const one = {
      name: "one",
      snapshot: vi.fn(() => Promise.resolve({ snapshotId: "snapshot-1" })),
      stop: () => Promise.reject(new Error("It has ended")),
      delete: vi.fn(() => Promise.resolve()),
    };
    vi.spyOn(Vercel, "create").mockResolvedValue(one as never);
    vi.spyOn(Vercel, "get").mockResolvedValue({ totalActiveCpuDurationMs: 8000 } as never);
    const made = await openVercel().create(spec(60));
    await made.snapshot("files");
    // In case nothing deletes it.
    expect(one.snapshot).toHaveBeenCalledWith({ expiration: 24 * 3600_000 });
    expect(await made.destroy()).toEqual({ cpuSeconds: 8 });
    expect(one.delete).toHaveBeenCalledOnce();
  });

  it("has E2B end a sandbox in time", async () => {
    const make = vi.spyOn(E2b, "create").mockResolvedValue({ sandboxId: "one" } as never);
    await openE2b().create(spec(60));
    expect(make).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        timeoutMs: 60_000,
        network: expect.objectContaining({ denyOut: ["0.0.0.0/0"] }) as unknown,
      }),
    );
    // What the clean-up looks for.
    const { metadata } = (make.mock.calls[0] as unknown[])[1] as { metadata: unknown };
    const list = vi.spyOn(E2b, "list").mockReturnValue(pages([]) as never);
    vi.spyOn(E2b, "listSnapshots").mockReturnValue(pages([]) as never);
    vi.spyOn(Secret, "list").mockReturnValue(pages([]) as never);
    await openE2b().cleanUp();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ query: { metadata } }));
  });

  it("ends a sandbox on E2B, and deletes the key that was made for it", async () => {
    const kill = vi.fn(() => Promise.resolve(true));
    const commands = { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) };
    vi.spyOn(E2b, "create").mockResolvedValue({ sandboxId: "one", kill, commands } as never);
    const add = vi.spyOn(Secret, "create").mockResolvedValue({} as never);
    const destroy = vi.spyOn(Secret, "destroy").mockResolvedValue(true);
    const key = { host: "localhost", header: "x-api-key", value: "made-up" };
    const made = await openE2b().create({ ...spec(60), network: { allow: [], inject: key } });
    await made.destroy();
    expect(kill).toHaveBeenCalledOnce();
    expect(destroy.mock.calls.map(([name]) => name)).toEqual(add.mock.calls.map(([name]) => name));
    expect(add).toHaveBeenCalledOnce();
  });

  it("takes only an answer of E2B for a refusal of a snapshot", async () => {
    const createSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new SandboxError("400: snapshot_filesystem_only_disabled"))
      .mockRejectedValueOnce(new TimeoutError("The operation was aborted due to timeout"));
    vi.spyOn(E2b, "create").mockResolvedValue({ sandboxId: "one", createSnapshot } as never);
    const made = await openE2b().create(spec(60));
    await expect(made.snapshot("files")).rejects.toBeInstanceOf(SnapshotRefused);
    await expect(made.snapshot("files")).rejects.toBeInstanceOf(TimeoutError);
  });

  it("removes only what the trial made on Vercel, also when some of it has gone already", async () => {
    const names = ["artisan-trial-gone", "artisan-trial-left", "of-someone-else"];
    vi.spyOn(Vercel, "list").mockResolvedValue(names.map((name) => ({ name })) as never);
    const removed: string[] = [];
    vi.spyOn(Vercel, "get").mockImplementation(({ name }) => {
      if (name === "artisan-trial-gone") {
        return Promise.reject(new APIError(new Response(null, { status: 404 })));
      }
      return Promise.resolve({ delete: () => Promise.resolve(removed.push(name)) } as never);
    });
    expect(await openVercel().cleanUp()).toBe(1);
    expect(removed).toEqual(["artisan-trial-left"]);
  });

  it("removes from E2B the sandboxes it finds, and only the trial's own snapshots and secrets", async () => {
    // A snapshot whose id never arrived here, because E2B answered too late.
    const take = vi.fn<(options: { name: string }) => Promise<unknown>>(() =>
      Promise.reject(new Error("timed out")),
    );
    vi.spyOn(E2b, "create").mockResolvedValue({ sandboxId: "a", createSnapshot: take } as never);
    const made = await openE2b().create(spec(60));
    await expect(made.snapshot("files")).rejects.toThrow("timed out");
    const name = take.mock.calls[0]?.[0].name ?? "";
    const snapshots = [
      { snapshotId: "late", names: [`project/${name}:default`] },
      { snapshotId: "agent", names: ["project/artisan-trial-agent:default"] },
      { snapshotId: "other", names: [] },
    ];
    vi.spyOn(E2b, "listSnapshots").mockReturnValue(pages(snapshots) as never);
    const deleteSnapshot = vi.spyOn(E2b, "deleteSnapshot").mockResolvedValue(true);
    vi.spyOn(E2b, "list").mockReturnValue(
      pages([{ sandboxId: "a" }], [{ sandboxId: "b" }]) as never,
    );
    const secrets = pages([{ name: "artisan-trial-1" }, { name: "of-someone-else" }]);
    vi.spyOn(Secret, "list").mockReturnValue(secrets as never);
    const kill = vi.spyOn(E2b, "kill").mockResolvedValue(true);
    const destroy = vi.spyOn(Secret, "destroy").mockResolvedValue(true);
    expect(await openE2b().cleanUp()).toBe(4);
    expect(deleteSnapshot.mock.calls.map(([id]) => id)).toEqual(["late"]);
    expect(kill.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    expect(destroy.mock.calls.map(([name]) => name)).toEqual(["artisan-trial-1"]);
  });
});

/** A list as E2B's library gives it, one page after another. */
const pages = (...all: object[][]) => ({
  get hasNext() {
    return all.length > 0;
  },
  nextItems: () => Promise.resolve(all.shift()),
});

it("lets the part that is running end after Ctrl+C, and ends it when the trial ends", async () => {
  const apart = new URL("../dev/hosts/apart.ts", import.meta.url).href;
  const file = join(folder, "ended");
  const program = `
    import { runApart, startApart } from ${JSON.stringify(apart)};
    process.on("SIGINT", () => undefined);
    const other = startApart("sh", ["-c", "sleep 2; echo late > ${file}"]);
    console.log("ready");
    console.log(await runApart("sh", ["-c", "cat; sleep 1; echo ' to the end'"], "ran"));
    process.exit();`;
  // In a group of its own, as a program that a terminal starts.
  const trial = spawn(process.execPath, ["--input-type=module-typescript", "-e", program], {
    detached: true,
  });
  let said = "";
  const closed = new Promise((resolve) => trial.on("close", resolve));
  trial.stdout.setEncoding("utf8").on("data", (text: string) => {
    if (said === "") setTimeout(() => process.kill(-(trial.pid ?? 0), "SIGINT"), 300);
    said += text;
  });
  await closed;
  expect(said).toContain("ran to the end");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await expect(readFile(file)).rejects.toThrow(/ENOENT/);
});

it.concurrent.each<[how: string, signals: NodeJS.Signals[]]>([
  ["a closed terminal", ["SIGHUP"]],
  ["a plain kill", ["SIGTERM"]],
  ["a second Ctrl+C", ["SIGINT", "SIGINT"]],
])("closes what is open and ends its processes after %s", async (_, signals) => {
  const own = await mkdtemp(join(tmpdir(), "signals-"));
  const file = (name: string) => new URL(`../dev/hosts/${name}.ts`, import.meta.url).href;
  const program = `
    import { writeFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { startApart, withFolder } from ${JSON.stringify(file("apart"))};
    import { endOnSignals } from ${JSON.stringify(file("signals"))};
    endOnSignals(new AbortController(), async () => {
      await setTimeout(200);
      writeFileSync("closed", "");
    });
    startApart("sh", ["-c", "sleep 2; echo late > late"]);
    await withFolder(async (folder) => {
      console.log(folder);
      await setTimeout(60_000);
    });`;
  const trial = spawn(process.execPath, ["--input-type=module-typescript", "-e", program], {
    cwd: own,
  });
  const closed = new Promise((resolve) => trial.on("close", resolve));
  const inFolder = await new Promise<Buffer>((resolve) => trial.stdout.once("data", resolve));
  for (const signal of signals) {
    trial.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(await closed).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  expect(await readdir(own)).toEqual(["closed"]);
  // It can hold a token.
  await expect(readdir(inFolder.toString().trim())).rejects.toThrow(/ENOENT/);
  await rm(own, { recursive: true });
});

it("removes a secret that is cut in two from what a failed command said", async () => {
  const secret = `made-up-${"x1Y2z3".repeat(5)}`;
  holdSecrets([secret]);
  // The last 1000 characters start in the middle of it.
  const script = `printf '${secret}${"-".repeat(985)}' >&2; exit 1`;
  const said = await runApart("sh", ["-c", script]).catch(String);
  expect(said).toContain("exit code 1");
  expect(said).not.toContain(secret.slice(-10));
});

it("makes the port private again however the program is ended", async () => {
  const gh = `#!/bin/sh\necho "$4" >> ${join(folder, "ports")}\n`;
  await writeFile(join(folder, "gh"), gh, { mode: 0o755 });
  const ports = () => readFile(join(folder, "ports"), "utf8").catch(() => "");
  const program = fileURLToPath(new URL("../dev/try-hosts.ts", import.meta.url));
  const env = {
    ...{ PATH: `${folder}:${process.env["PATH"] ?? ""}`, E2B_API_KEY: "made-up-".repeat(3) },
    // It never gets further than the port, because this address does not exist.
    ...{ CODESPACE_NAME: "none", GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: "invalid" },
  };
  for (const signals of [["SIGHUP"], ["SIGTERM"], ["SIGINT", "SIGINT"]] as const) {
    await rm(join(folder, "ports"), { force: true });
    const trial = spawn(process.execPath, [program, "--only", "e2b", "--port", "0"], {
      ...{ cwd: folder, env },
    });
    const closed = new Promise((resolve) => trial.on("close", resolve));
    await vi.waitFor(async () => {
      expect(await ports()).toMatch(/^[1-9]\d*:public\n$/);
    }, 10_000);
    for (const signal of signals) trial.kill(signal);
    await closed;
    expect(await ports()).toMatch(/^(\d+):public\n(\1:private\n)+$/);
  }
}, 30_000);

it("counts only the processor time of the job, not what the machine did before", async () => {
  let reading = 0;
  const run = (script: string) => {
    // User time in hundredths of a second, before and after the job.
    const stat = () => `cpu ${["50000", "50800"][reading++] ?? ""} 0 0 1 1 0 0 0\n100`;
    const stdout = script.includes("/proc/stat") ? stat() : "";
    return Promise.resolve({ code: 0, stdout, stderr: "" });
  };
  create.mockResolvedValue({ ...sandbox, run, write: () => Promise.resolve() });
  try {
    const notebook = await Notebook.open(host, join(folder, "notes.json"), 3600);
    for (const name of partNames(1)) {
      if (name !== "round 1") await notebook.part(name, () => Promise.resolve("done before"));
    }
    const nothing = new Uint8Array();
    await tryHost({
      host: { ...host, snapshotKinds: ["files"], price: () => 1 },
      job: { code: nothing, change: nothing, installCommand: "", checkCommand: "", registry: "" },
      ...{ notebook, rounds: 1, key: "", hostModule: "", standIn: new StandIn("", 1) },
      ...{ standInUrl: "", say: () => undefined },
    });
    expect(notebook.notes.parts["round 1"]).toMatchObject({ result: { cpuSeconds: 8 } });
  } finally {
    create.mockResolvedValue(sandbox);
  }
});

it("repeats only the parts that failed", async () => {
  const work = vi.fn(() => Promise.resolve("first"));
  const first = await open();
  await first.part("works", work);
  await first.part("fails", () => Promise.reject(new Error("no luck")));
  const again = await open();
  await again.part("works", work);
  await again.part("fails", () => Promise.resolve("now it does"));
  expect(work).toHaveBeenCalledOnce();
  expect(again.notes.parts).toEqual({
    works: { result: "first" },
    fails: { result: "now it does" },
  });
});

const inject = { host: "model.test", header: "x-api-key", value: "made-up" };

it("lets a sandbox on Vercel reach only what is listed", () => {
  const forward = { host: "api.test", to: "https://proxy.test" };
  expect(vercelPolicy({ allow: ["registry.test"], inject, forward })).toEqual({
    allow: {
      "registry.test": [],
      "model.test": [{ transform: [{ headers: { "x-api-key": "made-up" } }] }],
      "api.test": [{ forwardURL: "https://proxy.test" }],
    },
  });
});

it("lets a sandbox on E2B reach only what is listed, and no name server", () => {
  const network = e2bNetwork({ allow: ["registry.test"], inject }, "a-secret");
  expect(network).toMatchObject({
    allowOut: ["registry.test", "model.test"],
    denyOut: ["0.0.0.0/0"],
    dnsServers: [],
  });
  const { rules } = network as { rules: Record<string, unknown> };
  expect(JSON.stringify(rules["model.test"])).toContain("a-secret");
  // E2B gets the key as a secret, and the settings of a sandbox only name it.
  expect(JSON.stringify(network)).not.toContain("made-up");
});

it("reports the median and the range of the rounds", () => {
  const round = (seconds: number) => ({
    result: {
      ...{ secondsToFirstCommand: seconds, secondsToInstall: 1, secondsToCheck: 1 },
      ...{ cpuSeconds: 1, jobSeconds: 1, listPrice: 1, snapshots: [] },
    },
  });
  const parts = { "round 1": round(9), "round 2": round(2), "round 3": round(4) };
  expect(report("Any", { host: "Any", parts, sandboxes: [], snapshots: [] })).toContain(
    "| Seconds to a first command | 4.0 (2.0 to 9.0) |",
  );
});

it("says what was refused or not tried, and what the service itself counted", () => {
  const round = {
    ...{ secondsToFirstCommand: 1, secondsToInstall: 1, secondsToCheck: 1, secondsForNames: 0.5 },
    ...{ cpuSeconds: 7, countedCpuSeconds: 8, jobSeconds: 1, listPrice: 1 },
    snapshots: [
      { kind: "files", refused: "not turned on" },
      { kind: "all", secondsToTake: 3, secondsToFirstCommand: 2, secondsForNames: 0.7 },
    ],
  };
  const parts = { "round 1": { result: round } };
  const notes = { host: "Any", parts, sandboxes: [], snapshots: [] };
  const lines = report("Any", notes, ["round 1", "key"]);
  expect(lines).toContain("| Snapshot (files) | REFUSED in 1 of 1 rounds: not turned on |");
  expect(lines).toContain("| Seconds to take a snapshot (all) | 3.0 (3.0 to 3.0) |");
  expect(lines).toContain("| CPU seconds that the service counted | 8.0 (8.0 to 8.0) |");
  expect(lines).toContain("| Of those seconds, for writing host names (all) | 0.7 (0.7 to 0.7) |");
  expect(lines.filter((line) => line.includes("not tried"))).toEqual(["| key | not tried |"]);
  expect(lines).toContain("| Of the seconds to start, for writing host names | 0.5 (0.5 to 0.5) |");
});
