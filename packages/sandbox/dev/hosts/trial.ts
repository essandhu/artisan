import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import { removeSecrets } from "@artisan/core";

import { startApart } from "./apart.ts";
import {
  SnapshotRefused,
  type Finished,
  type TrialHost,
  type TrialNetwork,
  type TrialSandbox,
} from "./host.ts";
import { secondsSince, type Notebook } from "./notebook.ts";
import type { StandIn } from "./stand-in.ts";

/** The small job: a repo with a change in it, which is installed and checked. */
export interface Job {
  /** A .tar.gz with one folder around everything, as GitHub makes it. */
  code: Uint8Array;
  change: Uint8Array;
  installCommand: string;
  checkCommand: string;
  /** What the install has to reach. */
  registry: string;
}

export interface TrialOptions {
  host: TrialHost;
  /** The file whose `openHost` makes the same host in another process. */
  hostModule: string;
  notebook: Notebook;
  job: Job;
  rounds: number;
  /** Made up. It must not be found in a sandbox. */
  key: string;
  standIn: StandIn;
  /** Where the internet finds the stand-in. */
  standInUrl: string;
  /** How long the sandbox that has to end by itself may take. */
  shortSeconds?: number;
  lateSeconds?: number;
  say: (line: string) => void;
  signal?: AbortSignal;
}

const APP = "/workspace/app";
const ROUND_SECONDS = 15 * 60;

/** All parts that a host can have, in order. */
export const partNames = (rounds: number): string[] => [
  "images",
  ...Array.from({ length: rounds }, (_, index) => `round ${String(index + 1)}`),
  ...["reattach", "key", "forward", "docker", "ends by itself"],
];

/** Does every part that is not done yet. Returns the names of those that failed. */
export async function tryHost(options: TrialOptions): Promise<string[]> {
  const { host, notebook, rounds, say, signal } = options;
  const parts: [string, () => Promise<unknown>][] = [
    [
      "images",
      async () => {
        const start = performance.now();
        await host.prepare(say);
        return { seconds: secondsSince(start) };
      },
    ],
    ...Array.from({ length: rounds }, (_, index): [string, () => Promise<unknown>] => [
      `round ${String(index + 1)}`,
      () => round(options),
    ]),
    ["reattach", () => reattach(options)],
    ["key", () => tryKey(options)],
    ...(host.canForward
      ? [["forward", () => tryForward(options)] satisfies [string, () => Promise<unknown>]]
      : []),
    ["docker", () => tryDocker(options)],
    ["ends by itself", () => endsByItself(options)],
  ];
  const failed: string[] = [];
  for (const [name, work] of parts) {
    if (signal?.aborted) break;
    say(`${host.name}: ${name}`);
    const part = await notebook.part(name, work);
    if ("error" in part) {
      failed.push(name);
      say(`${host.name}: ${name} FAILED: ${part.error}`);
      // Nothing can start without them.
      if (name === "images") break;
    }
  }
  return failed;
}

/** From a new sandbox to a passed check, and the same again from a snapshot. */
function round({ host, notebook, job }: TrialOptions): Promise<unknown> {
  const network: TrialNetwork = { allow: [job.registry] };
  return notebook.withSandbox(
    "round",
    { from: "agent", network, seconds: ROUND_SECONDS },
    async (sandbox, secondsToCreate) => {
      const start = performance.now();
      const firstCommand = await timed(sandbox, "true");
      const cpuBefore = await readCpuSeconds(sandbox);
      const { stdout: user } = await must(sandbox, "id -un");
      const { stdout: uid } = await must(sandbox, "id -u");
      await must(sandbox, `mkdir -p ${APP} && chown -R ${uid.trim()} ${APP}`, { root: true });
      await sandbox.write("/tmp/code.tar.gz", job.code);
      await sandbox.write("/tmp/change.diff", job.change);
      await must(
        sandbox,
        `cd ${APP} && tar xzf /tmp/code.tar.gz --strip-components=1 && git apply /tmp/change.diff`,
      );
      const install = await timed(sandbox, inApp(job.installCommand));
      const check = await timed(sandbox, inApp(job.checkCommand));
      const files = await listFiles(sandbox);
      const cpuSeconds = sum(await readCpuSeconds(sandbox), -cpuBefore);
      const jobSeconds = sum(secondsToCreate, secondsSince(start));

      const snapshots: object[] = [];
      for (const kind of host.snapshotKinds) {
        const taken = await notebook
          .withSnapshot(sandbox, kind, async (id, secondsToTake) => ({
            kind,
            secondsToTake,
            ...(await notebook.withSandbox(
              `restore ${kind}`,
              { from: { snapshot: id }, network, seconds: ROUND_SECONDS },
              async (restored, secondsToRestore) => {
                const first = await timed(restored, "true");
                const same = (await listFiles(restored)) === files;
                if (!same)
                  throw new Error(`Files are missing or different after a ${kind} snapshot`);
                return {
                  secondsToFirstCommand: sum(secondsToRestore, first),
                  ...namesOf(restored),
                  secondsToCheck: await timed(restored, inApp(job.checkCommand)),
                };
              },
            )),
          }))
          .catch((error: unknown) => {
            // A host may offer only some kinds, and the rest of the round is still worth keeping.
            if (error instanceof SnapshotRefused) return { kind, refused: error.message };
            throw error;
          });
        snapshots.push(taken);
      }
      if (snapshots.every((taken) => "refused" in taken)) {
        throw new Error(`No snapshot could be taken: ${JSON.stringify(snapshots)}`);
      }
      return {
        user: user.trim(),
        secondsToFirstCommand: sum(secondsToCreate, firstCommand),
        ...namesOf(sandbox),
        secondsToInstall: install,
        secondsToCheck: check,
        jobSeconds,
        cpuSeconds,
        listPrice: host.price({ seconds: jobSeconds, cpuSeconds }),
        snapshots,
      };
    },
  );
}

const inApp = (command: string) => `cd ${APP} && export CI=true && ${command}`;
const namesOf = ({ secondsForNames }: TrialSandbox) =>
  secondsForNames === undefined ? {} : { secondsForNames };
const sum = (a: number, b: number) => Math.round((a + b) * 10) / 10;

/** The content of every file, without the caches that a check may write. */
const listFiles = async (sandbox: TrialSandbox): Promise<string> =>
  (
    await must(
      sandbox,
      `cd ${APP} && find . -type f -not -path '*/.cache/*' -print0 | sort -z | xargs -0 sha256sum | sha256sum`,
    )
  ).stdout.trim();

/**
 * What the processors did since the machine started, in any program. That can be before the sandbox
 * did, because E2B goes on from a machine that it saved.
 */
async function readCpuSeconds(sandbox: TrialSandbox): Promise<number> {
  const { stdout } = await must(sandbox, "head -n 1 /proc/stat && getconf CLK_TCK");
  const [line = "", ticks = ""] = stdout.trim().split("\n");
  // user nice system idle iowait irq softirq steal. Idle and waiting cost nothing.
  const [user = 0, nice = 0, system = 0, , , irq = 0, softirq = 0] = line
    .split(/\s+/)
    .slice(1)
    .map(Number);
  return Math.round(((user + nice + system + irq + softirq) / Number(ticks)) * 10) / 10;
}

const LINES = 200;
const STRANGE_CODE = 7;

interface Heard {
  firstLine: number | null;
  missing: number;
  repeated: number;
  exitCode: number | null;
}

/**
 * Starts a command in one process, ends that process without warning, and picks the command up in
 * another. The command also writes to a file, because that shows whether it went on by itself.
 */
function reattach({ host, hostModule, notebook }: TrialOptions): Promise<unknown> {
  return notebook
    .withSandbox(
      "reattach",
      { from: "agent", network: { allow: [] }, seconds: 10 * 60 },
      async (sandbox) => {
        const script =
          `i=1; while [ $i -le ${String(LINES)} ]; do echo "line $i"; echo "line $i" >> /tmp/lines; ` +
          `i=$((i+1)); sleep 0.1; done; echo done >> /tmp/lines; exit ${String(STRANGE_CODE)}`;
        const first = talk(hostModule, ["start", sandbox.id, script]);
        const commandId = await first.until(
          ({ text, id }) => id !== undefined && text.length > 100,
        );
        first.kill();
        const { text: heardBefore } = first.heard;

        const second = talk(hostModule, ["follow", sandbox.id, commandId]);
        const whileRunning = await second.ended();
        const afterEnd = await talk(hostModule, ["follow", sandbox.id, commandId]).ended();

        const { stdout: file } = await must(
          sandbox,
          "for i in $(seq 30); do grep -q done /tmp/lines && break; sleep 1; done; cat /tmp/lines",
        );
        return {
          linesBeforeTheCut: linesIn(heardBefore).length,
          whileRunning: compare(whileRunning),
          afterEnd: compare(afterEnd),
          commandWentOn: file.includes("done") && linesIn(file).length === LINES,
        };
      },
    )
    .then((result) => {
      if (!result.commandWentOn) {
        throw new Error(`${host.name} ended the command when its connection was cut`);
      }
      const problems = [
        ["While it ran", problemOf(result.whileRunning)],
        ["After it had ended", problemOf(result.afterEnd)],
      ].flatMap(([when, problem]) => (problem === undefined ? [] : [`${when ?? ""}: ${problem}.`]));
      if (problems.length > 0) {
        // The file does not make up for it here, but it counts when the host is chosen.
        throw new Error(
          `Not all of a command's output came through to the process that picked it up. ` +
            `${problems.join(" ")} A file that the command wrote in the sandbox was complete.`,
        );
      }
      return result;
    });
}

function problemOf(heard: Heard | { error: string }): string | undefined {
  if ("error" in heard) return `it could not be picked up (${heard.error})`;
  if (heard.missing > 0) {
    return (
      `${String(heard.missing)} of ${String(LINES)} lines were lost, ` +
      `and the first to arrive was ${heard.firstLine === null ? "none" : String(heard.firstLine)}`
    );
  }
  if (heard.exitCode !== STRANGE_CODE) {
    return `it gave exit code ${String(heard.exitCode)} and not ${String(STRANGE_CODE)}`;
  }
  return undefined;
}

const linesIn = (text: string) => [...text.matchAll(/^line (\d+)$/gm)].map(([, n]) => Number(n));

function compare({ text, code, error }: Said): Heard | { error: string } {
  if (error !== undefined) return { error: removeSecrets(error) };
  const lines = linesIn(text);
  const different = new Set(lines);
  return {
    firstLine: lines[0] ?? null,
    missing: LINES - different.size,
    repeated: lines.length - different.size,
    exitCode: code ?? null,
  };
}

interface Said {
  text: string;
  id?: string;
  code?: number | null;
  error?: string;
}

/** Runs other-process.ts, which says each thing that happens on a line of its own. */
function talk(hostModule: string, args: string[]) {
  const program = fileURLToPath(new URL("other-process.ts", import.meta.url));
  const child = startApart(process.execPath, [program, hostModule, ...args]);
  child.stdin.end();
  const heard: Said = { text: "" };
  let rest = "";
  let errors = "";
  let changed: () => void = () => undefined;
  child.stderr.setEncoding("utf8").on("data", (text: string) => (errors += text));
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const said = JSON.parse(line) as Partial<Said>;
      heard.text += said.text ?? "";
      Object.assign(heard, { ...said, text: heard.text });
    }
    changed();
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => {
      resolve();
    });
  });
  // A service that says nothing more must not hold up the trial.
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
  void closed.finally(() => {
    clearTimeout(timer);
  });
  return {
    heard,
    kill: () => child.kill("SIGKILL"),
    async until(enough: (heard: Said) => boolean): Promise<string> {
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          changed = () => {
            if (enough(heard)) resolve();
          };
          changed();
        }),
      ]);
      if (heard.id === undefined || !enough(heard)) {
        throw new Error(`The command did not start: ${heard.error ?? removeSecrets(errors, 500)}`);
      }
      return heard.id;
    },
    async ended(): Promise<Said> {
      await closed;
      if (heard.code === undefined && heard.error === undefined) {
        heard.error = removeSecrets(errors, 500) || "It never said that the command had ended";
      }
      return heard;
    },
  };
}

/** Sends requests that need the key, and looks for the key inside. */
function tryKey({ host, notebook, job, key, standIn, standInUrl }: TrialOptions): Promise<unknown> {
  const url = new URL("/v1/messages", standInUrl);
  const network: TrialNetwork = {
    allow: [job.registry],
    inject: { host: url.hostname, header: "x-api-key", value: key },
  };
  return notebook.withSandbox(
    "key",
    { from: "agent", network, seconds: 10 * 60 },
    async (sandbox) => {
      standIn.arrivals.length = 0;
      const mark = `mark-${randomBytes(12).toString("hex")}`;
      const { stdout: marked } = await must(
        sandbox,
        `for folder in /tmp /dev/shm; do [ ! -w $folder ] || { echo ${mark} > $folder/mark && echo $folder/mark; }; done`,
      );
      await host.start(sandbox.id, `export MARK=${mark}; exec sleep 300`, () => undefined);
      // Both, because programs differ in which certificates they trust.
      const withCurl = await ask(sandbox, "curl", url.href, "curl");
      const withNode = await ask(sandbox, "node", url.href, "node");
      let wasRefused = false;
      // More than one, because a request of Node's may not have arrived and then did not count.
      for (let count = 0; count < 3 && !wasRefused; count += 1) {
        wasRefused = (await ask(sandbox, "curl", url.href, "one more")).status === 429;
      }
      const arrived = standIn.arrivals.map(({ hadKey, body }) => ({ hadKey, body }));
      if (withCurl.status !== 200 || !arrived[0]?.hadKey) {
        throw new Error(`The key did not arrive: ${withCurl.text}`);
      }

      if (!wasRefused) {
        throw new Error("The requests were never refused, so a proxy of ours could not stop a run");
      }

      const found = await search(sandbox, key);
      const foundMark = await search(sandbox, mark);
      const markFiles = marked.trim().split("\n");
      if (!markFiles.every((file) => foundMark.files.includes(file)) || !foundMark.processes) {
        throw new Error("The search is not complete, because it missed the mark it left itself");
      }
      if (found.files.length > 0 || found.processes)
        throw new Error("The key was found in the sandbox");

      const registry = await reach(sandbox, `https://${job.registry}/`);
      if (!registry) throw new Error("A listed host could not be reached");
      const refused: Record<string, boolean> = {};
      for (const address of NOT_LISTED) refused[address] = !(await reach(sandbox, address));
      // Code in a sandbox can know an address, so a name must not open it either.
      refused[BY_ADDRESS.url] = !(await reach(sandbox, BY_ADDRESS.url, BY_ADDRESS.options));
      const open = Object.keys(refused).filter((address) => !refused[address]);
      if (open.length > 0) throw new Error(`Reached without being listed: ${open.join(", ")}`);
      return {
        nodeWorks: withNode.status === 200,
        ...(withNode.status !== 200 && { nodeSaid: withNode.text }),
        marksFound: markFiles,
        refused: Object.keys(refused),
      };
    },
  );
}

/** One of each kind, and the name server that E2B leaves open unless told otherwise. */
const NOT_LISTED = [
  "https://example.com/",
  "http://example.com/",
  "https://1.1.1.1/",
  "https://8.8.8.8/",
];
const BY_ADDRESS = {
  url: "https://one.one.one.one/",
  options: "--resolve one.one.one.one:443:1.1.1.1",
};

/** Has requests for the model's own host sent to the stand-in. */
function tryForward({ notebook, standIn, standInUrl }: TrialOptions): Promise<unknown> {
  const host = "api.anthropic.com";
  const network: TrialNetwork = { allow: [], forward: { host, to: standInUrl } };
  return notebook.withSandbox(
    "forward",
    { from: "agent", network, seconds: 5 * 60 },
    async (sandbox) => {
      standIn.arrivals.length = 0;
      const answer = await ask(sandbox, "curl", `https://${host}/v1/messages`, "forwarded");
      const [arrival] = standIn.arrivals;
      if (arrival?.forwardedFrom !== host || arrival.body !== "forwarded") {
        throw new Error(`The request did not come to the stand-in: ${answer.text}`);
      }
      if (answer.status !== 200) {
        throw new Error(`The sandbox did not get the answer of the stand-in: ${answer.text}`);
      }
      return { forwarded: host };
    },
  );
}

/** Asks as the agent would, with a placeholder where the key belongs. */
async function ask(
  sandbox: TrialSandbox,
  program: "curl" | "node",
  url: string,
  body: string,
): Promise<{ status: number; text: string }> {
  const script =
    program === "curl"
      ? `curl -sS -m 30 -w '\\n%{http_code}' -H 'x-api-key: placeholder' -d '${body}' '${url}'`
      : `node -e "fetch('${url}', { method: 'POST', headers: { 'x-api-key': 'placeholder' }, body: '${body}', signal: AbortSignal.timeout(30000) }).then(async (r) => console.log((await r.text()) + '\\n' + r.status))"`;
  const { stdout, stderr } = await sandbox.run(script);
  const status = Number(stdout.trim().split("\n").at(-1));
  return { status, text: `${stdout}${stderr}`.slice(-1000) };
}

/** Any answer counts, because a connection that only opens may still be refused after that. */
async function reach(sandbox: TrialSandbox, url: string, options = ""): Promise<boolean> {
  const { stdout } = await sandbox.run(
    `curl -s -k -m 15 ${options} -o /dev/null -w '%{http_code}' '${url}'`,
  );
  return /^[1-5]\d\d$/.test(stdout.trim());
}

/**
 * Looks in all files and in what every process was started with. The text goes in as a pattern that
 * does not match itself, so the search cannot find its own command.
 */
async function search(
  sandbox: TrialSandbox,
  text: string,
): Promise<{ files: string[]; processes: boolean }> {
  const pattern = `[${text.slice(0, 1)}]${text.slice(1)}`;
  const { stdout } = await must(
    sandbox,
    // Only real files, so /dev can stay in. Memory that looks like a folder is in there.
    `find / \\( -path /proc -o -path /sys \\) -prune -o -type f -print0 2>/dev/null | ` +
      `xargs -0r grep -laE '${pattern}' 2>/dev/null | head -n 20 | sed 's/^/file /'; ` +
      `grep -laE '${pattern}' /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | head -n 1 | sed 's/^/process /'; ` +
      "echo searched",
    { root: true },
  );
  if (!stdout.includes("searched")) throw new Error("The search did not get to its end");
  const files = [...stdout.matchAll(/^file (.*)$/gm)].map(([, file]) => file ?? "");
  return { files, processes: /^process /m.test(stdout) };
}

/** A repo's checks may need a database, as Artisan's own do. */
const DOCKER_SCRIPT = `
docker info > /dev/null 2>&1 || (dockerd > /tmp/dockerd.log 2>&1 &)
for i in $(seq 60); do docker info > /dev/null 2>&1 && break; sleep 1; done
docker info > /dev/null || { tail -n 20 /tmp/dockerd.log; exit 1; }
docker run --detach --name db --env POSTGRES_PASSWORD=trial public.ecr.aws/docker/library/postgres:17-alpine || exit 1
for i in $(seq 60); do docker exec db pg_isready --host 127.0.0.1 && exit 0; sleep 1; done
docker logs db; exit 1
`;

function tryDocker({ notebook }: TrialOptions): Promise<unknown> {
  return notebook.withSandbox(
    "docker",
    { from: "docker", network: "open", seconds: 10 * 60 },
    async (sandbox) => {
      const install =
        "command -v docker > /dev/null || (apt-get update -qq && apt-get install -yqq docker.io)";
      const secondsToInstall = await timed(sandbox, install, { root: true });
      const secondsToDatabase = await timed(sandbox, DOCKER_SCRIPT, { root: true });
      return { secondsToInstall, secondsToDatabase };
    },
  );
}

/** Nothing of ours ends this one. That it ends is what limits the cost after a crash. */
function endsByItself(options: TrialOptions): Promise<unknown> {
  const { host, notebook, shortSeconds = 60, lateSeconds = 30 } = options;
  return notebook.withSandbox(
    "ends by itself",
    { from: "agent", network: { allow: [] }, seconds: shortSeconds },
    async (sandbox, secondsToCreate) => {
      const start = performance.now();
      const last = shortSeconds + lateSeconds;
      while (await host.isRunning(sandbox.id)) {
        if (secondsSince(start) > last) {
          throw new Error(`Still running ${String(last)} seconds after it started`);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(2000, shortSeconds * 50)));
      }
      const ranFor = secondsSince(start);
      // It may have started as early as the request for it.
      if (ranFor + secondsToCreate < shortSeconds - 5) {
        throw new Error(`Ended after ${String(ranFor)} seconds, which is too early`);
      }
      return { secondsAllowed: shortSeconds, secondsRun: ranFor };
    },
  );
}

async function timed(
  sandbox: TrialSandbox,
  script: string,
  options?: { root?: boolean },
): Promise<number> {
  const start = performance.now();
  await must(sandbox, script, options);
  return secondsSince(start);
}

async function must(
  sandbox: TrialSandbox,
  script: string,
  options?: { root?: boolean },
): Promise<Finished> {
  const finished = await sandbox.run(script, options);
  if (finished.code !== 0) {
    const said = `${finished.stdout}\n${finished.stderr}`.trim().slice(-1500);
    throw new Error(
      `Exit code ${String(finished.code)} from: ${script.trim().slice(0, 200)}\n${said}`,
    );
  }
  return finished;
}
