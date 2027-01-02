import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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
