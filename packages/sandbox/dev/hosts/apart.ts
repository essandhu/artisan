import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { removeSecrets } from "@artisan/core";

/**
 * Starts a process that Ctrl+C does not reach. A terminal sends that to the whole process group,
 * and the trial first ends the part it is in. The process still ends when the trial does, as
 * long as that calls `process.exit`. See signals.ts.
 */
export function startApart(command: string, args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, { detached: true });
  const end = () => child.kill("SIGKILL");
  process.once("exit", end);
  child.on("close", () => process.off("exit", end));
  // It may end before it has read everything, and its exit code says that better.
  child.stdin.on("error", () => undefined);
  return child;
}

/** Runs a command to its end, and returns what it wrote. */
export async function runApart(command: string, args: string[], input = ""): Promise<string> {
  const child = startApart(command, args);
  child.stdin.end(input);
  const code = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const [ended, stdout, stderr] = await Promise.all([code, text(child.stdout), text(child.stderr)]);
  if (ended !== 0) {
    throw new Error(
      `${command} ended with exit code ${String(ended)}: ${removeSecrets(`${stdout}${stderr}`, 1000)}`,
    );
  }
  return stdout;
}

/** Gives `work` a folder that is removed in every case, also when `process.exit` ends the trial. */
export async function withFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "artisan-trial-"));
  const remove = () => {
    rmSync(folder, { recursive: true, force: true });
  };
  process.once("exit", remove);
  try {
    return await work(folder);
  } finally {
    remove();
    process.off("exit", remove);
  }
}
