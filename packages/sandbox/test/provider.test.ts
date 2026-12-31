import type {
  Command,
  ExecRef,
  OutputChunk,
  SandboxProvider,
  SandboxRef,
  SandboxSpec,
} from "@artisan/core";
import { FakeSandboxProvider } from "@artisan/sandbox";
import { afterEach, describe, expect, it } from "vitest";

interface ProviderUnderTest {
  name: string;
  /** Any Linux image with the standard command line tools. */
  image: string;
  /** Connects again to the same sandboxes, as a restarted server would. */
  connect: () => SandboxProvider;
}

/** Every provider must pass this whole file. To test a new one, add it here. */
const providers: ProviderUnderTest[] = [fake()];

function fake(): ProviderUnderTest {
  // The fake keeps its sandboxes in memory, so every connection has to be the same object.
  const provider = new FakeSandboxProvider();
  return { name: "fake", image: "any", connect: () => provider };
}

const bytes = (text: string) => new TextEncoder().encode(text);
const decode = (parts: Uint8Array[]) => Buffer.concat(parts).toString();
/** What a reference looks like after it was stored in Postgres and read back. */
const stored = <T>(ref: T) => JSON.parse(JSON.stringify(ref)) as T;

let keys = 0;
const newKey = () => `suite-${String(process.pid)}-${String(Date.now())}-${String(++keys)}`;

async function collect(output: AsyncIterable<OutputChunk>) {
  const chunks: OutputChunk[] = [];
  for await (const chunk of output) chunks.push(chunk);
  const exit = chunks.at(-1);
  if (exit?.kind !== "exit") throw new Error("The last chunk was not the exit");
  const written = chunks.filter((chunk) => chunk.kind === "output");
  expect(chunks).toHaveLength(written.length + 1);
  const from = (stream: string) =>
    decode(written.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.data));
  return { written, exit, stdout: from("stdout"), stderr: from("stderr") };
}

describe.each(providers)("$name sandbox provider", ({ image, connect }) => {
  const provider = connect();
  const created: SandboxRef[] = [];

  afterEach(async () => {
    await Promise.all(created.splice(0).map((ref) => provider.destroy(ref)));
  });

  const spec = (change: Partial<SandboxSpec> = {}): SandboxSpec => ({
    idempotencyKey: newKey(),
    source: { kind: "image", name: image },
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
  const command = (argv: string[], change: Partial<Command> = {}): Command => ({
    idempotencyKey: newKey(),
    argv,
    maxSeconds: 60,
    ...change,
  });
  const run = async (ref: SandboxRef, argv: string[], change?: Partial<Command>) =>
    collect(provider.output(await provider.exec(ref, command(argv, change)), 0));
  const write = (ref: SandboxRef, path: string, content: string) =>
    provider.writeFiles(ref, [{ path, content: bytes(content) }]);
  const read = async (ref: SandboxRef, path: string) =>
    decode([await provider.readFile(ref, path, 1000)]);

  describe("create", () => {
    it("returns the same sandbox for a repeated key, even at the same moment", async () => {
      const once = spec();
      const [first, second] = await Promise.all([provider.create(once), provider.create(once)]);
      created.push(first);
      expect(second).toEqual(first);
      expect(await connect().create(once)).toEqual(first);
    });

    it("keeps sandboxes with different keys apart", async () => {
      const [first, second] = [await create(), await create()];
      expect(second).not.toEqual(first);
      await write(first, "a.txt", "first");
      await expect(read(second, "a.txt")).rejects.toMatchObject({ code: "file_not_found" });
    });
  });

  describe("files", () => {
    it("returns exactly the bytes that were written, in new and existing folders", async () => {
      const ref = await create();
      const binary = Uint8Array.from({ length: 256 }, (_, i) => i);
      await provider.writeFiles(ref, [
        { path: "deep/er/binary", content: binary },
        { path: "empty", content: new Uint8Array() },
      ]);
      expect([...(await provider.readFile(ref, "deep/er/binary", 256))]).toEqual([...binary]);
      expect(await provider.readFile(ref, "empty", 0)).toHaveLength(0);
      await write(ref, "deep/er/binary", "replaced");
      expect(await read(ref, "deep/er/binary")).toBe("replaced");
    });

    it("keeps its own copy of what it is given and what it returns", async () => {
      const ref = await create();
      const content = Buffer.from("before");
      await provider.writeFiles(ref, [{ path: "a.txt", content }]);
      const source = await provider.snapshot(ref);
      content.fill("X");
      (await provider.readFile(ref, "a.txt", 100)).fill(0);
      expect(await read(ref, "a.txt")).toBe("before");
      expect(await read(await create({ source }), "a.txt")).toBe("before");
    });

    it("starts relative paths from the folder where commands start", async () => {
      const ref = await create();
      await write(ref, "src/a.txt", "hello");
      expect((await run(ref, ["cat", "src/a.txt"])).stdout).toBe("hello");
      expect((await run(ref, ["cat", "a.txt"], { cwd: "src" })).stdout).toBe("hello");
      const folder = (await run(ref, ["pwd"])).stdout.trim();
      expect(await read(ref, `${folder}/src/a.txt`)).toBe("hello");
      expect((await run(ref, ["cat", "a.txt"], { cwd: `${folder}/src` })).stdout).toBe("hello");
    });

    it("refuses to write a file where a folder is, or inside another file", async () => {
      const ref = await create();
      await write(ref, "dir/a.txt", "hello");
      for (const path of ["dir", ".", "dir/a.txt/b"]) {
        await expect(write(ref, path, "new"), path).rejects.toThrow();
      }
      expect(await read(ref, "dir/a.txt")).toBe("hello");
    });

    it("reads a file that a command wrote", async () => {
      const ref = await create();
      await write(ref, "a.txt", "hello");
      await run(ref, ["cp", "a.txt", "b.txt"]);
      expect(await read(ref, "b.txt")).toBe("hello");
    });

    it("refuses a missing file, and a file over the limit", async () => {
      const ref = await create();
      await write(ref, "a.txt", "12345");
      expect(await provider.readFile(ref, "a.txt", 5)).toHaveLength(5);
      await expect(provider.readFile(ref, "a.txt", 4)).rejects.toMatchObject({
        name: "SandboxError",
        code: "file_too_large",
      });
      await expect(provider.readFile(ref, "missing", 5)).rejects.toMatchObject({
        name: "SandboxError",
        code: "file_not_found",
      });
    });
  });

  describe("commands", () => {
    it("reports the exit code, and output from both streams", async () => {
      const ref = await create();
      await write(ref, "a.txt", "hello");
      const ok = await run(ref, ["cat", "a.txt"]);
      expect(ok).toMatchObject({ stdout: "hello", stderr: "" });
      expect(ok.exit).toEqual({ kind: "exit", code: 0, reason: "exited" });

      const failed = await run(ref, ["cat", "a.txt", "missing.txt"]);
      expect(failed.stdout).toBe("hello");
      expect(failed.stderr).toContain("missing.txt");
      expect(failed.exit).toEqual({ kind: "exit", code: 1, reason: "exited" });
    });

    it("passes arguments as they are, without a shell", async () => {
      const ref = await create();
      expect((await run(ref, ["echo", "$HOME; *", "a  b"])).stdout).toBe("$HOME; * a  b\n");
    });

    it("ends with a failing exit code when the program does not exist", async () => {
      const { exit } = await run(await create(), ["no-such-program"]);
      expect(exit).toMatchObject({ reason: "exited" });
      expect(exit.code).toBeGreaterThan(0);
    });

    it("ends with a failing exit code when its start folder is missing or is a file", async () => {
      const ref = await create();
      await write(ref, "a.txt", "hello");
      for (const cwd of ["missing", "a.txt"]) {
        const { stdout, exit } = await run(ref, ["echo", "ran"], { cwd });
        expect(stdout, cwd).not.toContain("ran");
        expect(exit, cwd).toMatchObject({ reason: "exited" });
        expect(exit.code, cwd).toBeGreaterThan(0);
      }
    });

    it("sees the variables it was given, and none of the harness's own", async () => {
      const ref = await create();
      process.env["ARTISAN_SUITE_VALUE"] = "from the harness";
      try {
        const name = ["printenv", "ARTISAN_SUITE_VALUE"];
        const env = { ARTISAN_SUITE_VALUE: "given" };
        expect((await run(ref, name, { env })).stdout).toBe("given\n");
        expect(await run(ref, name)).toMatchObject({ stdout: "", exit: { code: 1 } });
      } finally {
        delete process.env["ARTISAN_SUITE_VALUE"];
      }
    });

    it("runs once for a repeated key", async () => {
      const ref = await create();
      await write(ref, "a.txt", "old");
      const once = command(["cp", "a.txt", "b.txt"]);
      const [first, second] = await Promise.all([
        provider.exec(ref, once),
        provider.exec(ref, once),
      ]);
      expect(second).toEqual(first);
      await collect(provider.output(first, 0));

      await write(ref, "a.txt", "new");
      const third = await connect().exec(stored(ref), once);
      expect(third).toEqual(first);
      await collect(provider.output(third, 0));
      expect(await read(ref, "b.txt")).toBe("old");
    });

    it("uses a key again in another sandbox as a new command", async () => {
      const [first, second] = [await create(), await create()];
      const same = command(["cat", "a.txt"]);
      await write(first, "a.txt", "first");
      await write(second, "a.txt", "second");
      const outputs = [];
      for (const ref of [first, second]) {
        outputs.push((await collect(provider.output(await provider.exec(ref, same), 0))).stdout);
      }
      expect(outputs).toEqual(["first", "second"]);
    });
  });

  describe("output", () => {
    /** Prints a line, then keeps running. */
    const waiting = ["sh", "-c", "echo started; sleep 60"];

    const firstOutput = async (exec: ExecRef) => {
      for await (const chunk of connect().output(exec, 0)) return chunk;
      return undefined;
    };

    it("continues from any byte, including the middle of a character", async () => {
      const ref = await create();
      await write(ref, "a.txt", "aé✓");
      const exec = await provider.exec(ref, command(["cat", "a.txt", "missing.txt"]));
      const all = await collect(provider.output(exec, 0));
      const join = (chunks: typeof all.written) =>
        Buffer.concat(chunks.map((chunk) => chunk.data)).toString("hex");
      const total = join(all.written);

      const size = total.length / 2;
      for (let start = 0; start <= size; start++) {
        const rest = await collect(connect().output(stored(exec), start));
        expect(join(rest.written)).toBe(total.slice(start * 2));
        expect(rest.exit).toEqual(all.exit);
        let next = start;
        for (const chunk of rest.written) {
          expect(chunk.offset).toBe(next);
          next += chunk.data.length;
        }
      }
    });

    it("reattaches to a running command and follows it to its end", async () => {
      const ref = await create();
      const script = "echo one; sleep 1; echo two";
      const exec = await provider.exec(ref, command(["sh", "-c", script]));
      expect(await firstOutput(exec)).toMatchObject({ kind: "output", offset: 0 });

      const skipsFirstLine = await collect(connect().output(stored(exec), 4));
      expect(skipsFirstLine).toMatchObject({ stdout: "two\n", exit: { code: 0 } });
    });

    it("gives every reader all of the output", async () => {
      const ref = await create();
      const exec = await provider.exec(ref, command(["sh", "-c", "echo one; sleep 1; echo two"]));
      const readers = await Promise.all([1, 2].map(() => collect(provider.output(exec, 0))));
      expect(readers.map((reader) => reader.stdout)).toEqual(["one\ntwo\n", "one\ntwo\n"]);
    });

    it("ends with the exit after a kill, and keeps the sandbox", async () => {
      const ref = await create();
      const exec = await provider.exec(ref, command(waiting));
      await firstOutput(exec);
      const reading = collect(provider.output(exec, 0));
      await connect().kill(stored(exec));
      const { stdout, exit } = await reading;
      expect(stdout).toBe("started\n");
      expect(exit).toEqual({ kind: "exit", code: null, reason: "killed" });
      expect((await run(ref, ["echo", "still here"])).stdout).toBe("still here\n");
    });

    it("changes nothing when it kills a command that has ended", async () => {
      const exec = await provider.exec(await create(), command(["echo", "done"]));
      const before = await collect(provider.output(exec, 0));
      await provider.kill(exec);
      expect(await collect(provider.output(exec, 0))).toEqual(before);
    });

    it("ends a command that runs over its time", async () => {
      const { exit } = await run(await create(), waiting, { maxSeconds: 1 });
      expect(exit).toEqual({ kind: "exit", code: null, reason: "timed_out" });
    });
  });

  describe("snapshot", () => {
    it("starts new sandboxes from the files at that moment, after the first one is gone", async () => {
      const original = await create();
      await write(original, "a.txt", "before");
      const source = stored(await provider.snapshot(original));
      await write(original, "a.txt", "after");
      await provider.destroy(original);

      const [first, second] = [await create({ source }), await create({ source })];
      await write(first, "a.txt", "changed");
      expect(await read(second, "a.txt")).toBe("before");
    });
  });

  describe("preview", () => {
    it("gives each port its own address, for a limited time", async () => {
      const ref = await create();
      const [first, second] = [
        await provider.preview(ref, 3000),
        await provider.preview(ref, 3001),
      ];
      expect(new URL(first.url).protocol).toMatch(/^https?:$/);
      expect(second.url).not.toBe(first.url);
      expect(Date.parse(first.expiresAt)).toBeGreaterThan(Date.now());
    });
  });

  describe("destroy", () => {
    const lost = { name: "SandboxError", code: "lost" };

    it("makes every later use fail as lost, and can be repeated", async () => {
      const ref = await create();
      const exec = await provider.exec(ref, command(["echo", "done"]));
      await provider.destroy(ref);
      await connect().destroy(stored(ref));

      await expect(provider.exec(ref, command(["echo"]))).rejects.toMatchObject(lost);
      await expect(collect(provider.output(exec, 0))).rejects.toMatchObject(lost);
      await expect(provider.kill(exec)).rejects.toMatchObject(lost);
      await expect(read(ref, "a.txt")).rejects.toMatchObject(lost);
      await expect(write(ref, "a.txt", "a")).rejects.toMatchObject(lost);
      await expect(provider.snapshot(ref)).rejects.toMatchObject(lost);
      await expect(provider.preview(ref, 3000)).rejects.toMatchObject(lost);
    });

    it("tells whoever is reading a running command", async () => {
      const ref = await create();
      const exec = await provider.exec(ref, command(["sh", "-c", "echo started; sleep 60"]));
      const reading = expect(collect(provider.output(exec, 0))).rejects.toMatchObject(lost);
      await provider.destroy(ref);
      await reading;
    });
  });
});
