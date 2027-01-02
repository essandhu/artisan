// Runs the same small job on Vercel Sandbox and on E2B (task 16). It uses the free plans of both, so
// it spends nothing, but it needs an account with each. Only a person starts it, and no test does.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { holdSecrets, removeSecrets } from "@artisan/core";

import { E2B_VARIABLES } from "./hosts/e2b.ts";
import type { TrialHost } from "./hosts/host.ts";
import { Notebook } from "./hosts/notebook.ts";
import { report } from "./hosts/report.ts";
import { endOnSignals } from "./hosts/signals.ts";
import { StandIn } from "./hosts/stand-in.ts";
import { partNames, tryHost, type Job } from "./hosts/trial.ts";
import { VERCEL_VARIABLES } from "./hosts/vercel.ts";

const FOLDER = "trial-results/hosts";
/**
 * What was agreed. At full load this would be 6 CPU hours, and Vercel's free plan has 5. Vercel then
 * starts no more sandboxes, and charges nothing.
 */
const MAX_SECONDS = 3 * 3600;
const ROUNDS = 5;
/** The commit and one of the changes of the runs in task 15. */
const COMMIT = "da19dbba54e8509f0936e4183e8c27a18491fc48";
const CHANGE = "../../../docs/results/stage-1/changes/issue-3-a.diff";

const HOSTS = {
  vercel: { module: "./hosts/vercel.ts", variables: VERCEL_VARIABLES, secret: "VERCEL_TOKEN" },
  e2b: { module: "./hosts/e2b.ts", variables: E2B_VARIABLES, secret: "E2B_API_KEY" },
};

const stop = new AbortController();
/** The one that may be open to the internet. */
let openedPort: number | undefined;
let lastChange: Promise<unknown> = Promise.resolve();
endOnSignals(stop, closePort);

try {
  const { values } = parseArgs({
    options: { only: { type: "string" }, port: { type: "string", default: "8787" } },
  });
  const { only } = values;
  const names = (["vercel", "e2b"] as const).filter((name) => !only || name === only);
  if (names.length === 0) throw new Error("--only takes vercel or e2b");
  const missing = names
    .flatMap((name) => HOSTS[name].variables)
    .filter((variable) => !process.env[variable]);
  if (missing.length > 0) throw new Error(`Set these first: ${missing.join(", ")}`);
  holdSecrets(names.map((name) => process.env[HOSTS[name].secret] ?? ""));
  if (names.includes("vercel")) {
    await promisify(execFile)("docker", ["image", "inspect", "artisan-agent"]).catch(() => {
      throw new Error("Start Docker, and build the agent's image first with: pnpm agent:image");
    });
  }

  const { CODESPACE_NAME: codespace, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } =
    process.env;
  if (!codespace || !domain) throw new Error("Start this in a GitHub codespace");
  const key = `made-up-${randomBytes(24).toString("hex")}`;
  const standIn = new StandIn(key, 2);
  const port = await standIn.listen(Number(values.port));
  const standInUrl = `https://${codespace}-${String(port)}.${domain}`;
  try {
    await openPort(port, standInUrl);
    const job = await readJob();
    let failures = 0;
    for (const name of names) {
      const hostModule = new URL(HOSTS[name].module, import.meta.url).href;
      const { openHost } = (await import(hostModule)) as { openHost: () => TrialHost };
      const host = openHost();
      const file = `${FOLDER}/${name}.json`;
      const notebook = await Notebook.open(host, file, MAX_SECONDS);
      await notebook.tryCleanUp(console.log);
      try {
        const failed = await tryHost({
          ...{ host, hostModule, notebook, job, rounds: ROUNDS, key, standIn, standInUrl },
          ...{ say: console.log, signal: stop.signal },
        });
        failures += failed.length;
      } finally {
        if (!(await notebook.tryCleanUp(console.log))) failures += 1;
      }
      console.log(`\n${report(host.name, notebook.notes, partNames(ROUNDS)).join("\n")}\n`);
      console.log(
        `All of it is in ${file}. It holds no keys, but read it before others can see it.\n`,
      );
      if (stop.signal.aborted) break;
    }
    if (failures > 0) console.log("Start it again to repeat only what failed.");
    process.exitCode = failures > 0 || stop.signal.aborted ? 1 : 0;
  } finally {
    await closePort();
    standIn.close();
  }
} catch (error) {
  console.error(removeSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}

async function readJob(): Promise<Job> {
  const url = `https://codeload.github.com/essandhu/artisan-sample-app/tar.gz/${COMMIT}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)} for ${url}`);
  return {
    code: new Uint8Array(await response.arrayBuffer()),
    change: await readFile(fileURLToPath(new URL(CHANGE, import.meta.url))),
    installCommand: "pnpm install --frozen-lockfile",
    checkCommand: "pnpm check",
    registry: "registry.npmjs.org",
  };
}

async function setPort(port: number, visibility: "public" | "private"): Promise<void> {
  const codespace = process.env["CODESPACE_NAME"] ?? "";
  // One after the other, so that closing the port always has the last word.
  const change = lastChange.then(() =>
    promisify(execFile)(
      "gh",
      [
        "codespace",
        "ports",
        "visibility",
        `${String(port)}:${visibility}`,
        "--codespace",
        codespace,
      ],
      { timeout: 20_000 },
    ),
  );
  lastChange = change.catch(() => undefined);
  await change;
}

async function closePort(): Promise<void> {
  const port = openedPort;
  if (port === undefined) return;
  await setPort(port, "private").catch(() => {
    console.log(`Close port ${String(port)} yourself, in the Ports tab.`);
  });
  openedPort = undefined;
}

/** Makes the stand-in reachable from the internet, and waits until it is. */
async function openPort(port: number, url: string): Promise<void> {
  openedPort = port;
  await setPort(port, "public").catch(() => {
    console.log(
      `Open the Ports tab, right-click port ${String(port)}, and set Port Visibility to Public.`,
    );
  });
  for (let second = 0; second < 300 && !stop.signal.aborted; second += 3) {
    const text = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
      .then((response) => response.text())
      .catch(() => "");
    if (text === "ready") return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`Port ${String(port)} did not become public`);
}
