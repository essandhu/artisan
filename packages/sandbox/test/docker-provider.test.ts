import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ExecRef, SandboxRef, SandboxSpec, SnapshotRef } from "@artisan/core";
import { DockerSandboxProvider } from "@artisan/sandbox";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { docker, removeSnapshots, TEST_IMAGE } from "./docker.ts";

// What only Docker does. The rules for every provider are tested in provider.test.ts.

// The first test may have to download the image.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Whether this Docker can keep the system from ending a sandbox's own processes. */
const canSpare = await docker(
  ...[
    "run",
    "--rm",
    "--oom-score-adj=-1000",
    "--cap-add=SYS_RESOURCE",
    "--entrypoint=true",
    TEST_IMAGE,
  ],
).then(
  () => true,
  () => false,
);

const provider = new DockerSandboxProvider();
const created: SandboxRef[] = [];
const snapshots: SnapshotRef[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(created.splice(0).map((ref) => provider.destroy(ref)));
});
afterAll(() => removeSnapshots(snapshots));

const spec = (change: Partial<SandboxSpec> = {}): SandboxSpec => ({
  idempotencyKey: randomUUID(),
  source: { kind: "image", name: TEST_IMAGE },
  resources: { cpus: 1, memoryGb: 1 },
  network: { allowedHosts: [], injectedCredentials: [] },
  maxMinutes: 5,
  ...change,
});
const create = async (change?: Partial<SandboxSpec>) => {
  const ref = await provider.create(spec(change));
  created.push(ref);
  return ref;
};
const exec = (ref: SandboxRef, ...argv: string[]) =>
  provider.exec(ref, { idempotencyKey: randomUUID(), argv, maxSeconds: 60 });
async function follow(ref: ExecRef) {
  const parts: Uint8Array[] = [];
  for await (const chunk of provider.output(ref, 0)) {
    if (chunk.kind === "exit") return { output: Buffer.concat(parts).toString(), exit: chunk };
    parts.push(chunk.data);
  }
  throw new Error("The output had no exit");
}
const run = async (ref: SandboxRef, ...argv: string[]) => follow(await exec(ref, ...argv));
const node = (ref: SandboxRef, code: string) => run(ref, "node", "-e", code);
async function waitForOutput(ref: ExecRef) {
  for await (const chunk of provider.output(ref, 0)) return chunk;
  return undefined;
}
const containerName = (key: string) =>
  `artisan-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
/** Takes an id or a name. */
const exists = (container: string) =>
  docker("container", "inspect", container).then(
    () => true,
    () => false,
  );
/** Makes an image from the test image, by running a script in it as root. */
async function buildImage(script: string, ...changes: string[]) {
  const container = `artisan-test-${randomUUID()}`;
  const id = `artisan-snapshot:${randomUUID()}`;
  await docker("run", `--name=${container}`, "--entrypoint=sh", TEST_IMAGE, "-c", script);
  await docker("commit", ...changes.map((change) => `--change=${change}`), container, id);
  await docker("rm", container);
  snapshots.push({ kind: "snapshot", id });
  return { kind: "image" as const, name: id };
}
/** The command lines of everything running in a sandbox. */
const processes = (ref: SandboxRef) => docker("top", ref.id, "-eo", "pid,args");

it("limits processors, memory and swap", async () => {
  const ref = await create({ resources: { cpus: 0.5, memoryGb: 0.25 } });
  const format = "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}";
  const quarter = String(2 ** 28);
  expect(await docker("inspect", "--format", format, ref.id)).toBe(
    `500000000 ${quarter} ${quarter}`,
  );
});

// Where Docker cannot spare the sandbox's own processes, it is sometimes lost here (decision 14).
const memoryRetries = { retry: canSpare ? 0 : 2 };
it("ends a command that uses too much memory, and keeps the rest", memoryRetries, async () => {
  const ref = await create({ resources: { cpus: 1, memoryGb: 0.25 } });
  const { output, exit } = await node(
    ref,
    "console.log('started'); const all = []; for (;;) all.push(Buffer.alloc(1e7, 1))",
  );
  expect(output).toBe("started\n");
  expect(exit).toEqual({ kind: "exit", code: 137, reason: "exited" });
  expect((await run(ref, "echo", "still here")).output).toBe("still here\n");
});

it("makes commands the first to go when memory runs out, and spares the rest if it can", async () => {
  // On GitHub, Docker must allow it, so that this is always tested somewhere.
  if (process.env["CI"]) expect(canSpare).toBe(true);

  const ref = await create();
  // Waits, because a supervisor raises its own score for the moment in which it starts a command.
  const score = async (script: string) =>
    Number((await run(ref, "sh", "-c", `sleep 0.3; cat /proc/${script}/oom_score_adj`)).output);
  expect(await score("self")).toBe(500);
  // The container's first process, and the supervisor of this command.
  const spared = canSpare ? -1000 : 0;
  expect(await score("1")).toBe(spared);
  expect(await score("$PPID")).toBe(spared);
});

it("does not let a command protect itself from being ended when memory runs out", async () => {
  const ref = await create();
  const script = "echo -1000 >/proc/self/oom_score_adj; cat /proc/self/oom_score_adj";
  expect((await run(ref, "sh", "-c", `(${script}) 2>/dev/null`)).output).toBe("500\n");
});

it("does not let a command answer in place of a helper", async () => {
  const ref = await create();
  await run(ref, "mkfifo", "/tmp/pipe");
  // A preview's helper stays for as long as its connection, so there is time to look at it.
  const server = "net.createServer(() => console.log('open')).listen(3000, '127.0.0.1')";
  const serving = await exec(ref, "node", "-e", `${server}.on('listening', () => console.log(1))`);
  await waitForOutput(serving);
  const { url } = await provider.preview(ref, 3000);
  const page = fetch(url).catch(() => undefined);
  await vi.waitFor(async () => {
    expect(await processes(ref)).toContain("relay 3000");
  }, 10_000);
  const find = "for p in /proc/[0-9]*; do grep -qs relay $p/cmdline && echo $p; done";
  const helpers = (await run(ref, "sh", "-c", `${find} | grep -v self`)).output.split("\n");
  let looked = 0;
  for (const folder of helpers.filter((name) => name !== "")) {
    const args = (await run(ref, "sh", "-c", `tr '\\0' ' ' <${folder}/cmdline`)).output;
    if (!args.trimEnd().endsWith("relay 3000")) continue;
    looked++;
    expect((await run(ref, "ls", `${folder}/fd`)).exit.code).toBeGreaterThan(0);
    expect((await run(ref, "sh", "-c", `kill -9 ${folder.slice(6)}`)).exit.code).toBeGreaterThan(0);
  }
  expect(looked).toBeGreaterThan(0);
  await provider.destroy(ref);
  await page;
});

it("starts a command on a retry if nothing came to watch over it the first time", async () => {
  const ref = await create();
  const command = { idempotencyKey: "retried", argv: ["echo", "ran"], maxSeconds: 60 };
  const folder = `/artisan/commands/${containerName("retried").slice("artisan-".length)}`;
  await docker("exec", ref.id, "sh", "-c", `mkdir ${folder}; echo {} >${folder}/command`);
  await expect(provider.exec(ref, command)).rejects.toMatchObject({ code: "unavailable" });
  expect((await follow(await provider.exec(ref, command))).output).toBe("ran\n");
});

it("ends a sandbox when its time is up, without any help from the harness", async () => {
  const ref = await create({ maxMinutes: 3 / 60 });
  const reading = expect(run(ref, "sleep", "60")).rejects.toMatchObject({ code: "lost" });
  await reading;
  await vi.waitFor(async () => {
    expect(await exists(ref.id)).toBe(false);
  }, 10_000);
});

it("counts a sandbox as lost once its time is up, even if its own timer stood still", async () => {
  const ref = await create({ maxMinutes: 3 / 60 });
  await docker("pause", ref.id);
  await delay(3000);
  await expect(provider.readFile(ref, "a.txt", 1)).rejects.toMatchObject({ code: "lost" });
  expect(await exists(ref.id)).toBe(false);
});

it("stops waiting for a paused sandbox once its time is up", async () => {
  const ref = await create({ maxMinutes: 3 / 60 });
  await docker("pause", ref.id);
  await expect(run(ref, "echo")).rejects.toMatchObject({ code: "lost" });
});

it("makes a new sandbox when the one with the same key is past its time", async () => {
  const wanted = spec({ maxMinutes: 3 / 60 });
  const old = await provider.create(wanted);
  created.push(old);
  await docker("pause", old.id);
  await delay(3000);
  const ref = await provider.create({ ...wanted, maxMinutes: 5 });
  created.push(ref);
  expect(ref.id).not.toBe(old.id);
  expect((await run(ref, "echo", "ready")).output).toBe("ready\n");
});

it("removes a sandbox that was made but never started, after its time", async () => {
  const id = await docker(
    ...["create", `--name=${containerName(randomUUID())}`, "--label=artisan.sandbox=true"],
    ...["--label=artisan.expires=1", TEST_IMAGE],
  );
  await create();
  await vi.waitFor(async () => {
    expect(await exists(id)).toBe(false);
  }, 10_000);
});

it("never removes a container that someone else started from a snapshot", async () => {
  const ref = await create({ maxMinutes: 3 / 60 });
  const source = await provider.snapshot(ref);
  snapshots.push(source);
  // Has the labels of the sandbox that the snapshot was made from.
  const id = await docker("run", "--detach", "--entrypoint=sleep", source.id, "60");
  try {
    await delay(3000);
    await create();
    await delay(1000);
    expect(await exists(id)).toBe(true);
  } finally {
    await docker("rm", "--force", id);
  }
});

it("replaces a file that a command made read-only", async () => {
  const ref = await create();
  const write = (content: string) =>
    provider.writeFiles(ref, [{ path: "a.txt", content: Buffer.from(content) }]);
  await write("old");
  await run(ref, "chmod", "444", "a.txt");
  await write("new");
  expect((await run(ref, "cat", "a.txt")).output).toBe("new");
  // What belongs to root still cannot be replaced.
  const files = [{ path: "/etc/hostname", content: Buffer.from("x") }];
  await expect(provider.writeFiles(ref, files)).rejects.toThrow("EACCES");
});

it("finishes making a sandbox when the server died before it started", async () => {
  const wanted = spec();
  const id = await docker(
    ...["create", "--init", `--name=${containerName(wanted.idempotencyKey)}`],
    ...[`--label=artisan.expires=${String(Date.now() + 60_000)}`, "--volume=/artisan"],
    ...["--entrypoint=sleep", TEST_IMAGE, "60"],
  );
  const ref = await provider.create(wanted);
  created.push(ref);
  expect(ref.id).toBe(id);
  expect((await run(ref, "echo", "ready")).output).toBe("ready\n");
});

/**
 * On a busy machine, Docker refuses a second container with a name before it shows the first one.
 * This holds Docker in that moment, for a number of times that the container is looked up.
 */
async function hideContainer(name: string, lookups: number) {
  const folder = await mkdtemp(join(tmpdir(), "artisan-docker-"));
  const count = join(folder, "count");
  const script = `#!/bin/sh
PATH='${process.env["PATH"] ?? ""}'
for last; do :; done
if [ "$1 $2 $last" = "container inspect ${name}" ]; then
  echo >>'${count}'
  if [ "$(wc -l <'${count}')" -le ${String(lookups)} ]; then
    echo "Error response from daemon: No such container: $last" >&2
    exit 1
  fi
fi
exec docker "$@"
`;
  await writeFile(join(folder, "docker"), script, { mode: 0o755 });
  vi.stubEnv("PATH", `${folder}:${process.env["PATH"] ?? ""}`);
  return () => rm(folder, { recursive: true });
}

it("waits for a sandbox that Docker has named but does not show yet", async () => {
  const wanted = spec();
  const first = await provider.create(wanted);
  created.push(first);
  const remove = await hideContainer(containerName(wanted.idempotencyKey), 6);
  try {
    expect(await provider.create(wanted)).toEqual(first);
  } finally {
    await remove();
  }
});

it("is unavailable, not lost, when Docker never shows the sandbox it has named", async () => {
  const wanted = spec();
  created.push(await provider.create(wanted));
  const remove = await hideContainer(containerName(wanted.idempotencyKey), 1_000_000);
  try {
    await expect(provider.create(wanted)).rejects.toMatchObject({ code: "unavailable" });
  } finally {
    await remove();
  }
});

it("gives a sandbox no network, whatever it may reach through the proxy", async () => {
  const code = "console.log(Object.keys(os.networkInterfaces()).join())";
  expect((await node(await create(), code)).output.trim()).toMatch(/^(lo)?$/);
  expect(await processes(await create())).not.toContain("serve-proxy");
  const network = { allowedHosts: ["127.0.0.1"], injectedCredentials: [] };
  await expect(provider.create(spec({ network }))).rejects.toThrow("not a host");
});

it("runs commands as an ordinary user, who cannot touch what the harness keeps", async () => {
  const ref = await create();
  expect((await run(ref, "id", "-u")).output).toBe("1000\n");
  const status = (await run(ref, "cat", "/proc/self/status")).output;
  expect(status).toMatch(/CapEff:\s+0+\n/);
  expect(status).toMatch(/NoNewPrivs:\s+1\n/);
  for (const script of ["ls /artisan", "touch /artisan/x", "touch /x", "kill -9 $PPID"]) {
    expect((await run(ref, "sh", "-c", script)).exit.code, script).toBeGreaterThan(0);
  }
  expect((await run(ref, "sh", "-c", 'touch "$HOME/x" /workspace/x /tmp/x')).exit.code).toBe(0);
});

it("does not pass on the proxy in the developer's Docker settings, which may hold a password", async () => {
  const folder = await mkdtemp(join(tmpdir(), "artisan-docker-"));
  try {
    const host = await docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
    const proxy = "http://someone:not-a-real-password@proxy.invalid";
    const proxies = {
      default: { httpProxy: proxy, httpsProxy: proxy, ftpProxy: proxy, allProxy: proxy },
    };
    await writeFile(join(folder, "config.json"), JSON.stringify({ proxies }));
    vi.stubEnv("DOCKER_HOST", host);
    vi.stubEnv("DOCKER_CONFIG", folder);
    const plain = await docker("run", "--rm", "--entrypoint=env", TEST_IMAGE);
    expect(plain).toContain("not-a-real-password");

    const ref = await create();
    expect((await run(ref, "env")).output).not.toContain("proxy.invalid");
    expect(await docker("inspect", ref.id)).not.toContain("proxy.invalid");
  } finally {
    await rm(folder, { recursive: true });
  }
});

it("kills everything that a command started, even in a session of its own", async () => {
  const ref = await create();
  const child = "require('child_process').spawn('sleep', ['1234'], { detached: true })";
  const command = await exec(ref, "node", "-e", `${child}; console.log('started')`);
  await waitForOutput(command);
  expect(await processes(ref)).toContain("sleep 1234");
  await provider.kill(command);
  expect(await processes(ref)).not.toContain("sleep 1234");
});

it("ends a command that uses up the sandbox's processes, and disturbs no other sandbox", async () => {
  const [ref, other] = await Promise.all([
    create({ resources: { cpus: 2, memoryGb: 2 } }),
    create({ resources: { cpus: 1, memoryGb: 1 } }),
  ]);
  const fill = `sleep 1;
    for (;;) {
      my $child = fork;
      if (!defined $child) { select undef, undef, undef, 0.01 }
      elsif (!$child) { sleep 1000 while 1 }
    }`;
  const filling = run(ref, "perl", "-e", fill);
  // Starts programs all the while, which fails if the two share a limit.
  const script = "for i in $(seq 300); do sleep 0.01 || exit 9; done; echo fine";
  const beside = run(other, "sh", "-c", script);

  const { output, exit } = await filling;
  expect(output).toContain("ran out of processes");
  expect(exit).toEqual({ kind: "exit", code: 137, reason: "exited" });
  expect(await processes(ref)).not.toContain("perl");
  expect((await run(ref, "echo", "still here")).output).toBe("still here\n");
  expect((await beside).output).toBe("fine\n");
});

it("ends a command with its program, and does not wait for what that left running", async () => {
  const ref = await create();
  const { output, exit } = await run(ref, "sh", "-c", "sleep 1234 & echo done");
  expect(output).toBe("done\n");
  expect(exit.code).toBe(0);
  expect(await processes(ref)).not.toContain("sleep 1234");
});

it("reports a command as killed if what watched over it died", async () => {
  const ref = await create();
  const command = await exec(ref, "sh", "-c", "echo $PPID; sleep 1234");
  const first = await waitForOutput(command);
  if (first?.kind !== "output") throw new Error("There was no output");
  const supervisor = Buffer.from(first.data).toString().trim();
  const reading = follow(command);
  await docker("exec", ref.id, "sh", "-c", `kill -9 ${supervisor}`);
  expect((await reading).exit).toEqual({ kind: "exit", code: null, reason: "killed" });
  expect(await processes(ref)).not.toContain("sleep 1234");
});

it("keeps following a command while it cannot reach what watches over it", async () => {
  const ref = await create();
  const command = await exec(ref, "sh", "-c", "echo $PPID; sleep 4; exit 7");
  const first = await waitForOutput(command);
  if (first?.kind !== "output") throw new Error("There was no output");
  const supervisor = Buffer.from(first.data).toString().trim();
  // A supervisor that stands still accepts nothing, so its queue fills up and turns readers away.
  const fill = `
    process.kill(${supervisor}, "SIGSTOP");
    const path = "/artisan/commands/${command.id}/socket";
    const join = () => require("net").connect(path)
      .on("connect", join)
      .on("error", ({ code }) => {
        console.log(code);
        setTimeout(() => { process.kill(${supervisor}, "SIGCONT"); process.exit(); }, 2000);
      });
    join();`;
  const filling = docker("exec", ref.id, "node", "-e", fill);
  await delay(1000);
  const reading = follow(command);
  expect(await filling).toBe("EAGAIN");
  expect((await reading).exit).toEqual({ kind: "exit", code: 7, reason: "exited" });
});

/** An image whose Node first runs this code in each supervisor, with these imports and `noMemory`. */
async function imageWithFaults(code: string) {
  const faults = `import childProcess from "node:child_process";
    import fs from "node:fs";
    import net from "node:net";
    import { syncBuiltinESMExports } from "node:module";
    const noMemory = () => Object.assign(new Error("No memory"), { code: "ENOMEM" });
    if (process.argv.includes("supervise")) { ${code} }
    syncBuiltinESMExports();`;
  const wrapper = `#!/bin/sh\nexec /usr/local/bin/real-node --import /faults.mjs "$@"\n`;
  const write = (path: string, content: string) =>
    `echo ${Buffer.from(content).toString("base64")} | base64 -d >${path}`;
  const steps = [
    "cd /usr/local/bin && mv node real-node",
    write("/faults.mjs", faults),
    `${write("node", wrapper)} && chmod 755 node`,
  ];
  return buildImage(steps.join(" && "));
}

// When memory runs out, calls to the system fail for a moment, even in a process that is spared.
it("watches over a command to its end when memory runs out for a moment", async () => {
  const source = await imageWithFaults(`
    const failAtFirst = (name, applies) => {
      const real = fs[name];
      let left = 3;
      fs[name] = (...args) => {
        if (!applies(...args) || left-- <= 0) return real(...args);
        throw noMemory();
      };
    };
    failAtFirst("writeSync", () => true);
    failAtFirst("readdirSync", (path) => path === "/proc");
    failAtFirst("linkSync", (from, to) => to.endsWith("/exit"));
    const { listen } = net.Server.prototype;
    net.Server.prototype.listen = function (...args) {
      setTimeout(() => this.emit("error", noMemory()), 200);
      return listen.apply(this, args);
    };`);
  const ref = await create({ source });
  const { output, exit } = await run(ref, "sh", "-c", "echo one; sleep 2; echo two; exit 7");
  expect(output).toBe("one\ntwo\n");
  expect(exit).toEqual({ kind: "exit", code: 7, reason: "exited" });
});

it("says how a command ended if what watched over it failed just before", async () => {
  const source = await imageWithFaults("setTimeout(() => { throw noMemory(); }, 500);");
  const ref = await create({ source });
  const [ended, running] = [
    await exec(ref, "sh", "-c", "sleep 0.8; exit 7"),
    exec(ref, "sleep", "1234"),
  ];
  expect((await follow(ended)).exit).toEqual({ kind: "exit", code: 7, reason: "exited" });
  // Nothing would keep this one to its time.
  const { exit } = await follow(await running);
  expect(exit).toEqual({ kind: "exit", code: null, reason: "killed" });
  expect(await processes(ref)).not.toContain("sleep 1234");
});

it.each([
  ["while it runs", "setTimeout(lose, 300)"],
  // The last read fails, just after the program has ended.
  [
    "as it ends",
    `const { push } = child.stdout;
    child.stdout.push = (data) => {
      if (data !== null) return push.call(child.stdout, data);
      setTimeout(lose, 300);
      return false;
    }`,
  ],
])("does not say that a command ended by itself if its output was lost %s", async (_, when) => {
  const source = await imageWithFaults(`
    const { spawn } = childProcess;
    childProcess.spawn = (...args) => {
      const child = spawn(...args);
      const lose = () => child.stdout.destroy(noMemory());
      ${when};
      return child;
    };`);
  const ref = await create({ source });
  const end = async (script: string) => (await run(ref, "sh", "-c", script)).exit;
  const killed = { kind: "exit", code: null, reason: "killed" };
  expect(await end("sleep 0.8; exit 0")).toEqual(killed);
  expect(await end("sleep 0.8; echo lost; exit 0")).toEqual(killed);
  // This cannot pass for a success, and says that memory may have run out.
  expect(await end("sleep 0.8; kill -KILL $$")).toEqual({
    kind: "exit",
    code: 137,
    reason: "exited",
  });
});

it("gives the exit code a shell would when a signal ends a program", async () => {
  const { exit } = await run(await create(), "sh", "-c", "kill -TERM $$");
  expect(exit).toEqual({ kind: "exit", code: 143, reason: "exited" });
});

it("returns a lot of output whole and in order", async () => {
  const code = "for (let i = 0; i < 300000; i++) console.log(i)";
  const { output } = await node(await create(), code);
  const expected = Array.from({ length: 300_000 }, (_, i) => `${String(i)}\n`).join("");
  expect(output === expected).toBe(true);
});

it("leaves nothing running for a reader that has gone", async () => {
  const ref = await create();
  const command = await exec(ref, "sh", "-c", "echo started; sleep 1234");
  await waitForOutput(command);
  await vi.waitFor(async () => {
    expect(await processes(ref)).not.toContain(`follow ${command.id}`);
  }, 10_000);
  expect(await processes(ref)).toContain("sleep 1234");
});

it("leaves nothing running for a reader that goes while there is a lot left to read", async () => {
  const ref = await create();
  const print = "process.stdout.write('x'.repeat(2e7), () => setTimeout(() => {}, 1e6))";
  const command = await exec(ref, "node", "-e", print);
  await delay(1000);
  for await (const chunk of provider.output(command, 0)) {
    expect(chunk.kind).toBe("output");
    await delay(500); // Long enough for everything on the way to fill up.
    break;
  }
  await vi.waitFor(async () => {
    expect(await processes(ref)).not.toContain(`follow ${command.id}`);
  }, 10_000);
});

it("ends a command whose output fills the disk, and still says how it ended", async () => {
  const wanted = spec();
  await docker(
    ...["create", "--init", `--name=${containerName(wanted.idempotencyKey)}`],
    ...[`--label=artisan.expires=${String(Date.now() + 60_000)}`],
    ...["--mount=type=tmpfs,destination=/artisan,tmpfs-size=2m"],
    ...["--entrypoint=sleep", TEST_IMAGE, "60"],
  );
  const ref = await provider.create(wanted);
  created.push(ref);
  const command = await exec(ref, "sh", "-c", "yes; sleep 1234");
  await vi.waitFor(async () => {
    expect(await processes(ref)).not.toMatch(/yes|sleep 1234/);
  }, 10_000);
  const { output, exit } = await follow(command);
  expect(output.startsWith("y\ny\n")).toBe(true);
  expect(exit).toEqual({ kind: "exit", code: null, reason: "killed" });
});

it("does not hang when there is no room to say how a command ended", async () => {
  const wanted = spec();
  await docker(
    ...["create", "--init", `--name=${containerName(wanted.idempotencyKey)}`],
    ...[`--label=artisan.expires=${String(Date.now() + 60_000)}`],
    ...["--tmpfs=/artisan:size=4m,nr_inodes=40", "--entrypoint=sleep", TEST_IMAGE, "60"],
  );
  const ref = await provider.create(wanted);
  created.push(ref);
  const command = await exec(ref, "sleep", "2");
  const fill = "mkdir /artisan/fill; i=0; while : >/artisan/fill/$i; do i=$((i+1)); done";
  await docker("exec", ref.id, "sh", "-c", `(${fill}) 2>/dev/null; true`);
  await expect(follow(command)).rejects.toThrow("ENOSPC");
  await docker("exec", ref.id, "rm", "-r", "/artisan/fill");
  expect((await follow(command)).exit).toMatchObject({ kind: "exit" });
});

/** Ends its first thread, while another adds to a file. Nothing in the image can do this. */
const THREADED = `#include <pthread.h>
#include <stdio.h>
#include <unistd.h>
static void *work(void *unused) {
  for (;; usleep(100000)) {
    FILE *file = fopen("/tmp/alive", "a");
    fputc('x', file);
    fclose(file);
  }
}
int main(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, work, NULL);
  puts("started");
  fflush(stdout);
  pthread_exit(NULL);
}`;
const canCompile = process.platform === "linux" && spawnSync("cc", ["--version"]).status === 0;
it.runIf(canCompile || process.env["CI"])(
  "kills a program whose first thread has ended while others run",
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "artisan-threads-"));
    const program = join(folder, "threaded");
    const args = ["-static", "-pthread", "-x", "c", "-o", program, "-"];
    const { status, stderr } = spawnSync("cc", args, { input: THREADED });
    expect(status, String(stderr)).toBe(0);
    const content = await readFile(program);
    await rm(folder, { recursive: true });

    const ref = await create();
    await provider.writeFiles(ref, [{ path: "threaded", content }]);
    await run(ref, "chmod", "755", "threaded");
    const command = await exec(ref, "./threaded");
    await waitForOutput(command);
    await delay(500);
    await provider.kill(command);
    const { length } = await provider.readFile(ref, "/tmp/alive", 10_000);
    await delay(1000);
    expect(await provider.readFile(ref, "/tmp/alive", 10_000)).toHaveLength(length);
  },
);

it("never runs a program that a command left as root, even in a sandbox made from a snapshot", async () => {
  const folder = "/home/node/.local/bin";
  const path = await docker("run", "--rm", "--entrypoint=printenv", TEST_IMAGE, "PATH");
  const source = await buildImage(
    `mkdir -p ${folder} && chown -R node /home/node`,
    `ENV PATH ${folder}:${path}`,
  );
  const ref = await create({ source });
  const script = `#!/bin/sh\nid -u >>/tmp/ran\nexec /usr/local/bin/node "$@"\n`;
  await provider.writeFiles(ref, [{ path: `${folder}/node`, content: Buffer.from(script) }]);
  await run(ref, "cp", `${folder}/node`, `${folder}/sleep`);
  await run(ref, "sh", "-c", `echo 'id -u >>/tmp/ran; exec /bin/sleep "$@"' >${folder}/sleep`);
  await run(ref, "sh", "-c", `sed -i '1i #!/bin/sh' ${folder}/sleep; chmod 755 ${folder}/*`);
  const snapshot = await provider.snapshot(ref);
  snapshots.push(snapshot);
  for (const sandbox of [ref, await create({ source: snapshot })]) {
    expect((await run(sandbox, "echo", "hello")).output).toBe("hello\n");
    const ran = provider.readFile(sandbox, "/tmp/ran", 100);
    await expect(ran).rejects.toMatchObject({ code: "file_not_found" });
  }
});

it("does not give away a folder that an image names as the user's home", async () => {
  const source = await buildImage("sed -i 's#^node:.*#app:x:1000:1000::/:/bin/sh#' /etc/passwd");
  const ref = await create({ source });
  expect((await run(ref, "stat", "-c", "%u", "/")).output).toBe("0\n");
  expect((await run(ref, "printenv", "HOME")).output).toBe("/workspace\n");
});

it("fails at once for a command that never ran", async () => {
  const ref = await create();
  const unknown = { sandbox: ref, id: "0".repeat(32) };
  await expect(follow(unknown)).rejects.toThrow("never ran");
  await expect(provider.kill(unknown)).rejects.toThrow("never ran");
});

it("does not wait on a pipe that a command left where a file should be", async () => {
  const ref = await create();
  await run(ref, "mkfifo", "pipe");
  await expect(provider.readFile(ref, "pipe", 10)).rejects.toMatchObject({
    code: "file_not_found",
  });
  const files = [{ path: "pipe", content: Buffer.from("a") }];
  await expect(provider.writeFiles(ref, files)).rejects.toThrow();
});

it("refuses a file that is longer than it says", async () => {
  const reading = provider.readFile(await create(), "/proc/self/status", 10);
  await expect(reading).rejects.toMatchObject({ code: "file_too_large" });
});

it("waits while a snapshot has the sandbox paused", async () => {
  const ref = await create();
  await docker("pause", ref.id);
  const running = run(ref, "echo", "hello");
  await delay(500);
  await docker("unpause", ref.id);
  expect((await running).output).toBe("hello\n");
});

it("leaves commands and their output out of a snapshot", async () => {
  const ref = await create();
  const command = { idempotencyKey: "same", argv: ["cat", "a.txt"], maxSeconds: 60 };
  await provider.writeFiles(ref, [{ path: "a.txt", content: Buffer.from("before") }]);
  await follow(await provider.exec(ref, command));
  const source = await provider.snapshot(ref);
  snapshots.push(source);
  expect(await docker("run", "--rm", "--entrypoint=ls", source.id, "-A", "/artisan")).toBe("");

  const restored = await create({ source });
  await provider.writeFiles(restored, [{ path: "a.txt", content: Buffer.from("after") }]);
  expect((await follow(await provider.exec(restored, command))).output).toBe("after");
});

it("shows a page served in the sandbox, until the sandbox is gone", async () => {
  const ref = await create();
  const server = "http.createServer((q, r) => r.end('page ' + q.url)).listen(3000, 'localhost')";
  const command = await exec(ref, "node", "-e", `${server}.on('listening', () => console.log(1))`);
  await waitForOutput(command);
  const { url } = await provider.preview(ref, 3000);
  expect(new URL(url).hostname).toBe("127.0.0.1");
  const pages = ["a", "b"].map(async (path) => (await fetch(new URL(path, url))).text());
  expect(await Promise.all(pages)).toEqual(["page /a", "page /b"]);

  const nobody = await provider.preview(ref, 3001);
  await expect(fetch(nobody.url)).rejects.toThrow();
  await provider.destroy(ref);
  await expect(fetch(url)).rejects.toThrow();
});

it("shows the whole of a page when the app closes the connection right after it", async () => {
  const ref = await create();
  const app = `net.createServer((socket) => socket.on('error', () => {}).once('data', () =>
      socket.end('HTTP/1.0 200 OK\\r\\n\\r\\n' + 'x'.repeat(300000))))
    .listen(3000, '127.0.0.1', () => console.log('ready'))`;
  await waitForOutput(await exec(ref, "node", "-e", app));
  const { url } = await provider.preview(ref, 3000);
  for (let round = 0; round < 5; round++) {
    const pages = Array.from({ length: 6 }, async () => (await (await fetch(url)).text()).length);
    expect(await Promise.all(pages)).toEqual(pages.map(() => 300_000));
  }
});

it("leaves nothing running for a preview that was closed, even if the app keeps it open", async () => {
  const ref = await create();
  const app = `net.createServer({ allowHalfOpen: true }, (socket) => socket.on('error', () => {}).resume())
    .listen(3000, '127.0.0.1', () => console.log('ready'))`;
  await waitForOutput(await exec(ref, "node", "-e", app));
  const { url } = await provider.preview(ref, 3000);
  const page = new AbortController();
  const loading = fetch(url, { signal: page.signal }).catch(() => undefined);
  await vi.waitFor(async () => {
    expect(await processes(ref)).toContain("relay 3000");
  }, 10_000);
  await delay(500);
  page.abort();
  await loading;
  await vi.waitFor(async () => {
    expect(await processes(ref)).not.toContain("relay 3000");
  }, 5000);
});

it("gives no address for a sandbox that something else removed", async () => {
  const ref = await create();
  await new DockerSandboxProvider().destroy(ref);
  await expect(provider.preview(ref, 3000)).rejects.toMatchObject({ code: "lost" });
});

it("recovers after Docker's command line could not be started", async () => {
  const fresh = new DockerSandboxProvider();
  const wanted = spec();
  vi.stubEnv("PATH", "/nowhere");
  await expect(fresh.create(wanted)).rejects.toMatchObject({ code: "unavailable" });
  vi.unstubAllEnvs();
  created.push(await fresh.create(wanted));
});

it("says that it is unavailable, not that a sandbox is lost, when Docker does not answer", async () => {
  const ref = await create();
  const command = await exec(ref, "echo", "hello");
  vi.stubEnv("DOCKER_HOST", "unix:///no-such-docker.sock");
  const unavailable = { name: "SandboxError", code: "unavailable" };
  await expect(provider.create(spec())).rejects.toMatchObject(unavailable);
  await expect(follow(command)).rejects.toMatchObject(unavailable);
  await expect(provider.destroy(ref)).rejects.toMatchObject(unavailable);
  vi.unstubAllEnvs();
  expect((await follow(command)).output).toBe("hello\n");
});

it("explains what is wrong with a sandbox it cannot make, and leaves nothing behind", async () => {
  const noNode = spec({ source: await buildImage("rm /usr/local/bin/node") });
  await expect(provider.create(noNode)).rejects.toThrow("must have Node 18");
  // Stands in for a Node that is too old to run the helper.
  const old = "printf '#!/bin/sh\\nexit 1\\n' >/usr/local/bin/node";
  const oldNode = spec({ source: await buildImage(old) });
  await expect(provider.create(oldNode)).rejects.toThrow("must have Node 18");
  const volume = spec({ source: await buildImage("true", "VOLUME /workspace") });
  await expect(provider.create(volume)).rejects.toThrow("volume");
  const tooBig = spec({ resources: { cpus: 100_000, memoryGb: 1 } });
  await expect(provider.create(tooBig)).rejects.toThrow("could not create");
  for (const { idempotencyKey } of [noNode, oldNode, volume, tooBig]) {
    expect(await exists(containerName(idempotencyKey))).toBe(false);
  }
});
