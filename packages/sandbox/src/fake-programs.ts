import { posix } from "node:path";

/**
 * Stands in for a program inside a fake sandbox and returns its exit code. Once the command was
 * killed or its sandbox lost, everything on `process` throws, so the program changes nothing more.
 */
export type FakeProgram = (process: FakeProcess) => number | Promise<number>;

export interface FakeProcess {
  args: string[];
  /** The absolute path of the folder the command runs in. */
  cwd: string;
  env: Record<string, string>;
  /** Aborted when the command is killed, runs out of time or loses its sandbox. */
  signal: AbortSignal;
  stdout(data: string | Uint8Array): void;
  stderr(data: string | Uint8Array): void;
  /** Returns nothing when the file does not exist. */
  read(path: string): Uint8Array | undefined;
  write(path: string, content: string | Uint8Array): void;
  isFolder(path: string): boolean;
  hasProgram(name: string): boolean;
  /** Runs another program in this process, and returns its exit code. */
  run(argv: string[]): Promise<number>;
}

/** Throws unless there are this many arguments and none is an option. */
function expectArguments({ args }: FakeProcess, tool: string, min: number, max = min) {
  if (args.length < min || args.length > max || args.some((arg) => arg.startsWith("-"))) {
    throw new Error(`the fake ${tool} does not support these arguments: ${args.join(" ")}`);
  }
}

/**
 * Throws unless each path plainly names a file. A real system looks up every part of a path such
 * as `a.txt/` or `missing/../a.txt`, and may refuse it.
 */
function expectFilePaths({ args }: FakeProcess, tool: string) {
  for (const path of args) {
    const names = path.replace(/^\/|^(\.\.?\/)+/, "").split("/");
    if (names.some((name) => name === "" || name === "." || name === "..")) {
      throw new Error(`the fake ${tool} does not support the path ${path}`);
    }
  }
}

/**
 * Just enough of the usual tools for a test to use the same commands in a real sandbox. Each
 * refuses arguments it would handle differently, so that a command does not pass only here.
 */
export const standardPrograms: Record<string, FakeProgram> = {
  cat(process) {
    expectArguments(process, "cat", 1, Infinity);
    expectFilePaths(process, "cat");
    let code = 0;
    for (const path of process.args) {
      const content = process.read(path);
      if (content) {
        process.stdout(content);
      } else {
        process.stderr(`cat: ${path}: No such file or directory\n`);
        code = 1;
      }
    }
    return code;
  },

  /** Copies one file to a new name. Copying into a folder is refused. */
  cp(process) {
    expectArguments(process, "cp", 2);
    expectFilePaths(process, "cp");
    const [from = "", to = ""] = process.args;
    const target = posix.resolve(process.cwd, to);
    if (
      process.isFolder(target) ||
      !process.isFolder(posix.dirname(target)) ||
      target === posix.resolve(process.cwd, from)
    ) {
      throw new Error("the fake cp only copies one file to a new name in an existing folder");
    }
    const content = process.read(from);
    if (!content) {
      process.stderr(`cp: ${from}: No such file or directory\n`);
      return 1;
    }
    process.write(to, content);
    return 0;
  },

  echo(process) {
    if (/^-[neE]+$/.test(process.args[0] ?? "")) throw new Error("the fake echo has no options");
    process.stdout(`${process.args.join(" ")}\n`);
    return 0;
  },

  printenv(process) {
    expectArguments(process, "printenv", 1);
    const value = process.env[process.args[0] ?? ""];
    if (value === undefined) return 1;
    process.stdout(`${value}\n`);
    return 0;
  },

  pwd(process) {
    expectArguments(process, "pwd", 0);
    process.stdout(`${process.cwd}\n`);
    return 0;
  },

  /**
   * Runs plain commands separated by semicolons. Anything else is refused before any of it runs,
   * including built-ins such as `cd` and `set`, so that a script cannot pass only here.
   */
  async sh(process) {
    const [flag, script = ""] = process.args;
    if (flag !== "-c" || !/^[\w ./:=@;-]+$/.test(script)) {
      throw new Error("the fake shell only runs `sh -c` with plain commands separated by `;`");
    }
    const commands = script
      .replace(/; *$/, "")
      .split(";")
      .map((command) => command.split(" ").filter((word) => word !== ""));
    for (const [name] of commands) {
      if (name === undefined) throw new Error("the fake shell found an empty command");
      if (!process.hasProgram(name)) throw new Error(`the fake shell has no program \`${name}\``);
    }
    let code = 0;
    for (const argv of commands) code = await process.run(argv);
    return code;
  },

  async sleep(process) {
    expectArguments(process, "sleep", 1);
    const [time = ""] = process.args;
    if (!/^\d+(\.\d+)?$/.test(time)) throw new Error("the fake sleep takes a number of seconds");
    const seconds = Number(time);
    // The global timer, which tests can replace with a fake clock.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, seconds * 1000);
      process.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return 0;
  },
};
