import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { e2bNetwork } from "../dev/hosts/e2b.ts";
import type { TrialHost, TrialSandbox, TrialSpec } from "../dev/hosts/host.ts";
import { Notebook } from "../dev/hosts/notebook.ts";
import { report } from "../dev/hosts/report.ts";
import { vercelPolicy } from "../dev/hosts/vercel.ts";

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
const cleanUp = () => Promise.resolve(0);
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
