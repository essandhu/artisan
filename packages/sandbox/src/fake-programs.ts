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
  /** Runs another program in this process, and returns its exit code. */
  run(argv: string[]): Promise<number>;
}

/** Just enough of the usual tools for a test to use the same commands in a real sandbox. */
export const standardPrograms: Record<string, FakeProgram> = {
  cat(process) {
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

  cp(process) {
    const [from = "", to = ""] = process.args;
    const content = process.read(from);
    if (!content) {
      process.stderr(`cp: ${from}: No such file or directory\n`);
      return 1;
    }
    process.write(to, content);
    return 0;
  },

  echo(process) {
    process.stdout(`${process.args.join(" ")}\n`);
    return 0;
  },

  printenv(process) {
    const value = process.env[process.args[0] ?? ""];
    if (value === undefined) return 1;
    process.stdout(`${value}\n`);
    return 0;
  },

  pwd(process) {
    process.stdout(`${process.cwd}\n`);
    return 0;
  },

  /** Runs plain commands separated by semicolons. Quotes, pipes and variables are refused. */
  async sh(process) {
    const [flag, script = ""] = process.args;
    if (flag !== "-c" || !/^[\w\s./:=@;-]+$/.test(script)) {
      throw new Error("the fake shell only runs `sh -c` with plain commands separated by `;`");
    }
    let code = 0;
    for (const command of script.split(";")) {
      const argv = command.split(/\s+/).filter((word) => word !== "");
      if (argv.length > 0) code = await process.run(argv);
    }
    return code;
  },

  async sleep(process) {
    const seconds = Number(process.args[0]);
    if (!(seconds >= 0)) {
      process.stderr("sleep: invalid time\n");
      return 1;
    }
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
