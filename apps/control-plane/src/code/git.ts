import { spawn } from "node:child_process";

import { plainText } from "../problem.ts";

/**
 * Passed on from the harness's own environment. Nothing else is, because the rest can hold keys,
 * and variables such as `GIT_DIR` would change what a command works on.
 */
const PASSED_ON = [
  ...["PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"],
  ...["HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"],
];

/** Everything in git that runs a program, asks a person, or goes somewhere by itself is off. */
const SETTINGS = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.protectNTFS=true",
  "core.protectHFS=true",
  // An empty value also drops the helpers that the system's own settings list.
  "credential.helper=",
  "fetch.recurseSubmodules=false",
  "submodule.recurse=false",
  "transfer.bundleURI=false",
  "transfer.fsckObjects=true",
  // A token must not follow a redirect to another address.
  "http.followRedirects=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "protocol.allow=never",
];

const MAX_ERROR_BYTES = 10_000;
const DEFAULT_MAX_MS = 60_000;
const DEFAULT_MAX_BYTES = 100_000_000;

export interface GitOptions {
  /** The only way it may reach another repo, such as `https`. By default it reaches none. */
  protocol?: string;
  /** Sent with each request. Never shows in the command's arguments or in saved settings. */
  authorization?: string;
  input?: Uint8Array;
  maxMs?: number;
  /** The most it may print. */
  maxBytes?: number;
  /** Looks now and then whether the command may go on, and throws if not. */
  watch?: () => Promise<void>;
}

const WATCH_MS = 100;

function environment({ authorization }: GitOptions): NodeJS.ProcessEnv {
  // Next.js adds a field to this type that is always there, and the web app's tests use this too.
  const env = {} as NodeJS.ProcessEnv;
  for (const [name, value] of Object.entries(process.env)) {
    if (PASSED_ON.includes(name.toUpperCase())) env[name] = value;
  }
  return {
    ...env,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    ...(authorization !== undefined && {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
    }),
  };
}

/**
 * Runs git on a bare repo of the harness, and returns what it printed. Such a repo has no
 * checked-out files, so nothing in it is ever run. Never point this at a folder from a sandbox.
 */
export async function git(
  folder: string,
  args: string[],
  options: GitOptions = {},
): Promise<Buffer> {
  const { protocol, input, watch } = options;
  const { maxMs = DEFAULT_MAX_MS, maxBytes = DEFAULT_MAX_BYTES } = options;
  const settings = [...SETTINGS, ...(protocol ? [`protocol.${protocol}.allow=always`] : [])];
  const child = spawn(
    "git",
    [`--git-dir=${folder}`, ...settings.flatMap((setting) => ["-c", setting]), ...args],
    {
      env: environment(options),
      stdio: "pipe",
      windowsHide: true,
      // Gives it a group of its own, so that the programs it starts can be ended with it.
      detached: process.platform !== "win32",
    },
  );

  let problem: Error | undefined;
  const end = (error: Error) => {
    problem ??= error;
    endTree(child.pid);
  };
  const name = `git ${args[0] ?? ""}`;
  const timer = setTimeout(() => {
    end(new Error(`${name} took longer than ${String(maxMs / 1000)} seconds`));
  }, maxMs);
  let isWatching = false;
  const watcher = watch
    ? setInterval(() => {
        if (isWatching) return;
        isWatching = true;
        watch()
          .catch((error: unknown) => {
            end(error instanceof Error ? error : new Error(String(error)));
          })
          .finally(() => (isWatching = false));
      }, WATCH_MS)
    : undefined;

  const printed: Buffer[] = [];
  let size = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) end(new Error(`${name} printed too much`));
    else printed.push(chunk);
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    if (errors.length < MAX_ERROR_BYTES) errors += text;
  });
  // It may end before it has read everything. Its exit code then says why.
  child.stdin.on("error", () => undefined).end(input);

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject).on("close", resolve);
    });
    if (problem) throw problem;
    if (code !== 0) throw new Error(`${name} failed: ${plainText(errors.trim(), 1000)}`);
    return Buffer.concat(printed);
  } finally {
    clearTimeout(timer);
    clearInterval(watcher);
  }
}

function endTree(pid: number | undefined) {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on(
      "error",
      () => undefined,
    );
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // It has just ended.
  }
}
