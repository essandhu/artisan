import { spawn } from "node:child_process";

import { SandboxError } from "@artisan/core";

export interface Finished {
  /** Null when the command line itself was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_MESSAGE = 10_000;

/** Starts Docker's command line, which finds the same Docker that the developer uses. */
export function startDocker(args: string[]) {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  const failed = new Promise<never>((_, reject) => {
    // First of all, because an error that nobody listens for would end the harness.
    child.on("error", (error) => {
      reject(new SandboxError("unavailable", "Docker could not be started", { cause: error }));
    });
  });
  failed.catch(() => undefined);
  // When no more files can be opened, there are no streams, whatever the type says.
  if ((child.stdin as unknown) === undefined) {
    throw new SandboxError("unavailable", "Docker could not be started, for lack of open files");
  }

  // It may end before it has read its input. How it ended says more than this error.
  child.stdin.on("error", () => undefined);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(0, MAX_MESSAGE);
  });
  const closed = new Promise<Omit<Finished, "stdout">>((resolve) => {
    child.on("close", (code) => {
      resolve({ code, stderr: stderr.trim() });
    });
  });
  const ended = Promise.race([closed, failed]);
  // Whoever is still reading the output looks at this only later.
  ended.catch(() => undefined);
  return { child, ended };
}

export async function runDocker(...args: string[]): Promise<Finished> {
  const { child, ended } = startDocker(args);
  child.stdin.end();
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  return { ...(await ended), stdout: stdout.trim() };
}
