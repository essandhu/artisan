import { setImmediate } from "node:timers/promises";

import type { ExecRef, SandboxRef, SandboxSpec } from "@artisan/core";
import { FakeSandboxProvider, type FakeProgram } from "@artisan/sandbox";
import { afterEach, expect, it, vi } from "vitest";

// What only the fake does. The rules for every provider are tested in provider.test.ts.

afterEach(() => {
  vi.useRealTimers();
});

const spec: SandboxSpec = {
  idempotencyKey: "sandbox-1",
  source: { kind: "image", name: "any" },
  resources: { cpus: 1, memoryGb: 1 },
  network: { allowedHosts: [], injectedCredentials: [] },
  maxMinutes: 5,
};
const exec = (provider: FakeSandboxProvider, ref: SandboxRef, ...argv: string[]) =>
  provider.exec(ref, { idempotencyKey: argv.join(" "), argv, maxSeconds: 60 });

async function follow(provider: FakeSandboxProvider, ref: ExecRef) {
  let output = "";
  for await (const chunk of provider.output(ref, 0)) {
    if (chunk.kind === "exit") return { output, exit: chunk };
    output += new TextDecoder().decode(chunk.data);
  }
  throw new Error("The output had no exit");
}
const run = async (provider: FakeSandboxProvider, ref: SandboxRef, ...argv: string[]) =>
  follow(provider, await exec(provider, ref, ...argv));

it("runs programs that a test supplies, directly or through the shell", async () => {
  const pnpm: FakeProgram = (process) => {
    process.stdout(`pnpm ${process.args.join(" ")}\n`);
    process.write("report.txt", "1 failed");
    return 1;
  };
  const provider = new FakeSandboxProvider({ programs: { pnpm } });
  const ref = await provider.create(spec);
  const expected = { output: "pnpm check\n", exit: { code: 1, reason: "exited" } };
  expect(await run(provider, ref, "pnpm", "check")).toMatchObject(expected);
  expect(await run(provider, ref, "sh", "-c", "pnpm check")).toMatchObject(expected);
  expect(Buffer.from(await provider.readFile(ref, "report.txt", 100)).toString()).toBe("1 failed");
});

it("refuses shell syntax it does not know, instead of running it wrongly", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  for (const script of [
    "echo a && echo b",
    "echo a > b",
    "echo $HOME",
    'echo "a b"',
    "echo a\necho b",
  ]) {
    const { output, exit } = await run(provider, ref, "sh", "-c", script);
    expect(output, script).toContain("fake shell");
    expect(exit.code, script).toBe(1);
  }
});

it("refuses a whole script that names an unknown program, such as a shell built-in", async () => {
  const calls: string[] = [];
  const pnpm: FakeProgram = (process) => {
    calls.push(process.args.join(" "));
    return 0;
  };
  const provider = new FakeSandboxProvider({ programs: { pnpm } });
  const ref = await provider.create(spec);
  for (const first of ["set -e", "cd app", "exit 3", "export A=1", "CI=1 pnpm lint", ". env.sh"]) {
    const { output, exit } = await run(provider, ref, "sh", "-c", `pnpm lint; ${first}; pnpm test`);
    expect(output, first).toContain("fake shell");
    expect(exit.code, first).toBe(1);
  }
  expect(calls).toEqual([]);
});

it("refuses an empty command, except after a final semicolon", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  for (const script of ["echo a;; echo b", "; echo a", "echo a; ;", ";"]) {
    const { output, exit } = await run(provider, ref, "sh", "-c", script);
    expect(output, script).toContain("fake shell");
    expect(exit.code, script).toBe(1);
  }
  expect((await run(provider, ref, "sh", "-c", "echo a; ")).output).toBe("a\n");
});

// A real tool fails on these or does something else, so passing here would be misleading.
it.each([
  "cp b.txt",
  "cp -r dir copy",
  "cp b.txt .",
  "cp b.txt ..",
  "cp b.txt /",
  "cp b.txt dir",
  "cp b.txt new/",
  "cp b.txt new/x",
  "cp b.txt b.txt/x",
  "cp b.txt ./b.txt",
  "cp b.txt dir/z dir",
  "cp b.txt/ copy",
  "cp b.txt copy/.",
  "cp b.txt new/../copy",
  "cat",
  "cat -",
  "cat -n b.txt",
  "cat b.txt/",
  "cat new/../b.txt",
  "printenv",
  "printenv A B",
  "pwd -P",
  "sleep",
  "sleep 1m",
  "sleep -1",
  "sleep 0 0",
])("refuses `%s`, and changes nothing", async (line) => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  const files = ["b.txt", "dir/z"];
  await provider.writeFiles(
    ref,
    files.map((path) => ({ path, content: Buffer.from(path) })),
  );
  const { output, exit } = await run(provider, ref, ...line.split(" "));
  expect(output).toContain(`fake ${line.split(" ")[0] ?? ""}`);
  expect(exit.code).toBe(1);
  for (const path of files) {
    expect(Buffer.from(await provider.readFile(ref, path, 100)).toString()).toBe(path);
  }
});

it("accepts paths that start from the folder above, or from the root", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  await provider.writeFiles(ref, [{ path: "dir/z", content: Buffer.from("z") }]);
  for (const path of ["../dir/z", "./z", "/workspace/dir/z"]) {
    const command = { idempotencyKey: path, argv: ["cat", path], cwd: "dir", maxSeconds: 60 };
    expect((await follow(provider, await provider.exec(ref, command))).output, path).toBe("z");
  }
});

it("copies a file into a folder that exists, under the name it is given", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  await provider.writeFiles(ref, [{ path: "dir/z", content: Buffer.from("z") }]);
  for (const path of ["copy", "dir/copy"]) {
    expect((await run(provider, ref, "cp", "dir/z", path)).exit.code).toBe(0);
    expect((await run(provider, ref, "cat", path)).output).toBe("z");
  }
});

it("refuses options that its echo does not have", async () => {
  const provider = new FakeSandboxProvider();
  const { output, exit } = await run(provider, await provider.create(spec), "echo", "-n", "a");
  expect(output).toContain("fake echo");
  expect(exit.code).toBe(1);
});

it("holds a program to the same rules for paths as writeFiles", async () => {
  const save: FakeProgram = (process) => {
    process.write(process.args[0] ?? "", "new");
    return 0;
  };
  const provider = new FakeSandboxProvider({ programs: { save } });
  const ref = await provider.create(spec);
  await provider.writeFiles(ref, [{ path: "dir/a.txt", content: Buffer.from("old") }]);
  for (const path of ["dir", ".", "new/", "dir/a.txt/b"]) {
    expect((await run(provider, ref, "save", path)).exit.code, path).toBe(1);
  }
  expect((await run(provider, ref, "save", "new/b.txt")).exit.code).toBe(0);
});

it("shows a program's own error in the output", async () => {
  const broken: FakeProgram = () => {
    throw new Error("a mistake in the test");
  };
  const provider = new FakeSandboxProvider({ programs: { broken } });
  const { output, exit } = await run(provider, await provider.create(spec), "broken");
  expect(output).toContain("a mistake in the test");
  expect(exit.code).toBe(1);
});

it("lets a killed program change nothing", async () => {
  const resume = Promise.withResolvers<undefined>();
  const ended = Promise.withResolvers<unknown>();
  const stubborn: FakeProgram = async (process) => {
    await resume.promise;
    try {
      process.write("late.txt", "late");
    } catch (error) {
      ended.resolve(error);
    }
    return 0;
  };
  const provider = new FakeSandboxProvider({ programs: { stubborn } });
  const ref = await provider.create(spec);
  const running = await exec(provider, ref, "stubborn");
  await provider.kill(running);
  resume.resolve(undefined);
  expect(await ended.promise).toBeInstanceOf(Error);
  expect((await follow(provider, running)).exit.reason).toBe("killed");
  await expect(provider.readFile(ref, "late.txt", 10)).rejects.toMatchObject({
    code: "file_not_found",
  });
});

it("starts nothing more in a script that was killed", async () => {
  let started = false;
  const next: FakeProgram = () => {
    started = true;
    return 0;
  };
  const provider = new FakeSandboxProvider({ programs: { next } });
  const ref = await provider.create(spec);
  const running = await exec(provider, ref, "sh", "-c", "sleep 60; next");
  await provider.kill(running);
  await setImmediate();
  expect(started).toBe(false);
});

it("can lose a sandbox while a command runs", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  const reading = expect(run(provider, ref, "sleep", "60")).rejects.toMatchObject({ code: "lost" });
  await exec(provider, ref, "echo");
  provider.lose(ref);
  await reading;
});

it("loses a sandbox that reaches its time limit", async () => {
  vi.useFakeTimers();
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  await provider.writeFiles(ref, []);
  await vi.advanceTimersByTimeAsync(1);
  await expect(provider.writeFiles(ref, [])).rejects.toMatchObject({ code: "lost" });
});

it("can be unavailable for a while without losing anything", async () => {
  const provider = new FakeSandboxProvider();
  const ref = await provider.create(spec);
  const done = await exec(provider, ref, "echo", "hello");
  const unavailable = { name: "SandboxError", code: "unavailable" };

  provider.available = false;
  await expect(provider.create({ ...spec, idempotencyKey: "b" })).rejects.toMatchObject(
    unavailable,
  );
  await expect(follow(provider, done)).rejects.toMatchObject(unavailable);
  await expect(provider.destroy(ref)).rejects.toMatchObject(unavailable);

  provider.available = true;
  expect((await follow(provider, done)).output).toBe("hello\n");
});
