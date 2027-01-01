/**
 * Runs inside a Docker sandbox, on the image's own Node. `docker-provider.ts` sends this file's
 * text with each call, so nothing may import it, and it may import only what Node includes.
 *
 * A command runs as an ordinary user. What it printed and how it ended are kept by a supervisor
 * that runs as root, in a folder only root can open, so a command cannot change either.
 *
 * Every call reads a request from its input and answers with frames: one byte for the kind, four
 * for the length, then the content. An answer without a last `DONE` or `ERROR` was cut off.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lchownSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { get } from "node:http";
import { connect as connectHttp2 } from "node:http2";
import { connect, createServer, type Socket } from "node:net";
import { constants as system } from "node:os";
import { dirname } from "node:path";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

// Keep these the same as in docker-provider.ts.
const STDOUT = 1;
const STDERR = 2;
const DONE = 3;
const ERROR = 4;
const USER = 1000;
const HOME = "/workspace";
/** The harness reads these when `serve-proxy` ends or is ready. */
const PORT_IN_USE = 4;
const PORT_TAKEN = 5;
const READY_PATH = "/ready";
/** With fewer left than this, helpers could soon not start, so commands are ended. */
const MIN_FREE_PROCESSES = 256;
/** On a volume, so that a snapshot leaves it out. */
const STATE = "/artisan";

const COMMANDS = `${STATE}/commands`;
const HEADER_BYTES = 5;
const CHUNK_BYTES = 64 * 1024;
/** The longest time a timer can hold, about 24 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** What a shell gives for a program that SIGKILL ended, as the system does when memory runs out. */
const KILLED_CODE = 128 + system.signals.SIGKILL;

/** Starts the program without a shell reading its arguments. */
const START = `cd -P "$1" || exit 126
shift
[ $# -gt 0 ] || exit 127
exec "$@"`;

interface StoredCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  maxSeconds: number;
}

type Exit = { code: number; reason: "exited" } | { code: null; reason: "killed" | "timed_out" };

/** An error with a code from `SandboxErrorCode`. */
class CodedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const systemCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;

function frame(kind: number, content: Uint8Array): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(kind);
  header.writeUInt32BE(content.length, 1);
  return Buffer.concat([header, content]);
}

/**
 * Waits for a pipe that is full or empty. Node makes its standard pipes fail instead of wait once
 * anything touches `process.stdin` or `process.stdout`, which importing `node:process` also does.
 *
 * Also waits up to two seconds for memory. When it runs out, calls fail until the command that the
 * system ended has given its own back, even in a process that the system spares.
 */
function whenReady<T>(work: () => T): T {
  for (let triesForMemory = 400; ;) {
    try {
      return work();
    } catch (error) {
      const code = systemCode(error);
      if (code !== "EAGAIN" && (code !== "ENOMEM" || triesForMemory-- === 0)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

function writeAll(file: number, data: Uint8Array) {
  for (let done = 0; done < data.length;) {
    const from = done;
    done += whenReady(() => writeSync(file, data, from));
  }
}

const answer = (kind: number, content: Uint8Array) => {
  writeAll(1, frame(kind, content));
};
const answerJson = (kind: number, value: unknown) => {
  answer(kind, Buffer.from(JSON.stringify(value)));
};

function readInput(length: number): Buffer {
  const data = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const from = done;
    const read = whenReady(() => readSync(0, data, from, length - from, null));
    if (read === 0) throw new Error("The request was cut off");
    done += read;
  }
  return data;
}
const readRequest = () => JSON.parse(readInput(readInput(4).readUInt32BE()).toString()) as unknown;

/** The entry for the user that commands run as, which gives its name and home folder. */
function findUser() {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const [name = "", , id, , , home = ""] = line.split(":");
    if (id === String(USER)) return { name, home };
  }
  return undefined;
}

/** May run more than once, or twice at the same moment. */
function setUp() {
  chmodSync(STATE, 0o700);
  mkdirSync(COMMANDS, { recursive: true });
  if (!findUser()) {
    const users = readFileSync("/etc/passwd", "utf8").replace(/\n?$/, "\n");
    const folder = mkdtempSync("/etc/artisan-");
    const entry = `artisan:x:${String(USER)}:${String(USER)}::/home/artisan:/bin/sh\n`;
    writeFileSync(`${folder}/passwd`, users + entry, { mode: 0o644 });
    renameSync(`${folder}/passwd`, "/etc/passwd");
    rmSync(folder, { recursive: true });
  }
  mkdirSync(HOME, { recursive: true });
  chownSync(HOME, USER, USER);
  // An existing folder stays as it is, because an image may name any, such as `/`.
  const { home = HOME } = findUser() ?? {};
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true });
    lchownSync(home, USER, USER);
  }
}

/** The user's own home folder, or the one where commands start if it has none it can use. */
function findHome(): string {
  const { home = "" } = findUser() ?? {};
  return home !== "" && existsSync(home) && statSync(home).uid === USER ? home : HOME;
}

/**
 * Uses files and ports with the rights of a command, and no more. The process still belongs to
 * root, so a command cannot open, stop or answer for it.
 */
function actAsUser() {
  process.setgroups?.([]);
  process.setegid?.(USER);
  process.seteuid?.(USER);
}

function readFile() {
  actAsUser();
  const { path, maxBytes } = readRequest() as { path: string; maxBytes: number };
  const tooLarge = () =>
    new CodedError("file_too_large", `${path} is over ${String(maxBytes)} bytes`);
  let file: number;
  try {
    // Does not wait if the path is a pipe that nobody writes to.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(String(systemCode(error)))) throw error;
    throw new CodedError("file_not_found", `${path} does not exist`);
  }
  const info = fstatSync(file);
  if (!info.isFile()) throw new CodedError("file_not_found", `${path} is not a file`);
  if (info.size > maxBytes) throw tooLarge();

  // Some files are longer than they say, such as those in /proc, or one that is still growing.
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let total = 0;
  for (;;) {
    const read = readSync(file, chunk, 0, chunk.length, null);
    if (read === 0) return;
    total += read;
    if (total > maxBytes) throw tooLarge();
    answer(STDOUT, chunk.subarray(0, read));
  }
}

function openToReplace(path: string): number {
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NONBLOCK } = constants;
  const open = () => openSync(path, O_WRONLY | O_CREAT | O_TRUNC | O_NONBLOCK, 0o644);
  try {
    return open();
  } catch (error) {
    if (systemCode(error) !== "EACCES") throw error;
    // Its owner may still remove a read-only file, and make another in its place.
    rmSync(path);
    return open();
  }
}

function writeFiles() {
  actAsUser();
  const files = readRequest() as { path: string; size: number }[];
  for (const { path, size } of files) {
    mkdirSync(dirname(path), { recursive: true });
    const file = openToReplace(path);
    if (!fstatSync(file).isFile()) throw new Error(`${path} is not a file`);
    for (let left = size; left > 0;) {
      const chunk = readInput(Math.min(left, CHUNK_BYTES));
      writeAll(file, chunk);
      left -= chunk.length;
    }
    closeSync(file);
  }
}

const folderOf = (id: string) => `${COMMANDS}/${id}`;

/** Appears all at once, and an earlier one is kept. */
function writeOnce(path: string, content: string) {
  const folder = mkdtempSync(`${STATE}/new-`);
  writeFileSync(`${folder}/file`, content);
  try {
    linkSync(`${folder}/file`, path);
  } catch (error) {
    if (systemCode(error) !== "EEXIST") throw error;
  }
  rmSync(folder, { recursive: true });
}

const recordExit = (id: string, exit: Exit) => {
  whenReady(() => {
    writeOnce(`${folderOf(id)}/exit`, JSON.stringify(exit));
  });
};

async function start(id: string) {
  const command = readRequest() as StoredCommand;
  const folder = mkdtempSync(`${STATE}/new-`);
  writeFileSync(`${folder}/command`, JSON.stringify(command));
  writeFileSync(`${folder}/log`, "");
  // Given up when the disk is full, so that there is room to say how the command ended.
  writeFileSync(`${folder}/spare`, Buffer.alloc(CHUNK_BYTES, 1));
  let isFirst = true;
  try {
    // Fails if another call with the same key got here first, because that folder is not empty.
    renameSync(folder, folderOf(id));
  } catch (error) {
    if (!["ENOTEMPTY", "EEXIST"].includes(String(systemCode(error)))) throw error;
    rmSync(folder, { recursive: true });
    isFirst = false;
  }
  let isGone = () => false;
  if (isFirst) {
    const again = [...process.execArgv, "supervise", id];
    const supervisor = spawn(process.execPath, again, { detached: true, stdio: "ignore" });
    let hasEnded = false;
    supervisor.on("error", () => (hasEnded = true)).on("exit", () => (hasEnded = true));
    supervisor.unref();
    isGone = () => hasEnded;
  }
  await waitUntilStarted(id, isGone);
}

/** `isGone` says whether the supervisor is known to have ended. */
async function waitUntilStarted(id: string, isGone = () => false) {
  const folder = folderOf(id);
  if (!existsSync(folder)) throw new Error(`This sandbox never ran command ${id}`);
  const hasStarted = () => existsSync(`${folder}/pid`) || existsSync(`${folder}/exit`);
  for (let tries = 0; tries < 1000 && !isGone(); tries++) {
    if (hasStarted()) return;
    await delay(10);
  }
  if (hasStarted()) return;

  if (claim(id)) {
    // No supervisor got as far as running the command, and now none can. A retry starts afresh.
    const old = mkdtempSync(`${STATE}/new-`);
    renameSync(folder, `${old}/command`);
    rmSync(old, { recursive: true });
  } else if (!(await isWatched(id))) {
    // A supervisor died around the moment it ran the command, which must not run twice.
    await endOrphan(id);
    return;
  }
  throw new CodedError("unavailable", `Command ${id} did not start`);
}

/** Whoever claims a command decides whether it runs. Only the first to ask gets it. */
function claim(id: string): boolean {
  try {
    closeSync(openSync(`${folderOf(id)}/claimed`, "wx"));
    return true;
  } catch (error) {
    // Without the folder, another call has just cleared it away.
    if (!["EEXIST", "ENOENT"].includes(String(systemCode(error)))) throw error;
    return false;
  }
}

async function isWatched(id: string): Promise<boolean> {
  if (!existsSync(folderOf(id))) return true;
  return new Promise((resolve) => {
    const gone = waitUntilUnwatched(id, () => {
      resolve(true);
    });
    void gone.then(() => {
      resolve(false);
    });
  });
}

/** Runs `work` with a score that what it starts will keep. Only a process with rights can lower it. */
function withHigherScore<T>(work: () => T): T {
  const path = "/proc/self/oom_score_adj";
  const before = readFileSync(path, "utf8");
  writeFileSync(path, "500");
  try {
    return work();
  } finally {
    writeFileSync(path, before.trim());
  }
}

/** What the image sets for its programs. The helper's own differ, so that no file can change it. */
const imageVariables = (): Record<string, string> =>
  Object.fromEntries(
    readFileSync("/proc/1/environ", "utf8")
      .split("\0")
      .filter((line) => line.includes("=") && !/^LD_(PRELOAD|LIBRARY_PATH)=$/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

/** Some shells drop variables whose names they would not accept, so `env` sets those again. */
function withOddVariables(argv: string[], env: Record<string, string>): string[] {
  const odd = Object.entries(env).filter(([name]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (odd.length === 0 || argv.length === 0) return argv;
  return ["env", "--", ...odd.map(([name, value]) => `${name}=${value}`), ...argv];
}

/** Runs one command to its end, long after the call that started it has returned. */
async function supervise(id: string) {
  if (!claim(id)) return;
  const folder = folderOf(id);
  const { argv, cwd, env, maxSeconds } = JSON.parse(
    readFileSync(`${folder}/command`, "utf8"),
  ) as StoredCommand;
  const log = openSync(`${folder}/log`, "a");
  /** Output with a gap would mislead, so nothing more is kept after one. */
  let hasGap = false;
  const record = (kind: number) => (data: Uint8Array) => {
    if (hasGap) return;
    try {
      writeAll(log, frame(kind, data));
    } catch {
      hasGap = true;
      void end({ code: null, reason: "killed" });
    }
  };

  let child: ChildProcess | undefined;
  let closed: Promise<unknown> = Promise.resolve();
  let isEnding = false;
  const end = async (exit: Exit) => {
    if (isEnding) return;
    isEnding = true;
    try {
      if (child?.pid !== undefined) await killAll(child.pid);
      // The last output may still be on its way. A process that got away could hold it open.
      await Promise.race([closed, delay(1000)]);
      rmSync(`${folder}/spare`, { force: true });
      // With a gap, the code could pass for the result of a command whose output is whole. Only the
      // system's own kill is still told, which says that memory may have run out.
      const isMisleading = hasGap && exit.reason === "exited" && exit.code !== KILLED_CODE;
      recordExit(id, isMisleading ? { code: null, reason: "killed" } : exit);
    } finally {
      // Whatever went wrong, this must still end, so that a reader finds out and can try.
      process.exit();
    }
  };
  // Without this process nothing would keep the command to its time. If the cause is that memory ran
  // out, the system may have just ended the command, so that gets a moment to be noticed first.
  const endSoon = () => {
    setTimeout(() => void end({ code: null, reason: "killed" }), 1000);
  };
  process.on("uncaughtException", endSoon);
  const fail = (error: unknown) => {
    record(STDERR)(Buffer.from(`${String(error)}\n`));
    return end({ code: 126, reason: "exited" });
  };

  // An open connection shows that this supervisor is alive. Anything sent on one is a kill.
  const server = createServer((connection) => {
    connection.on("error", () => undefined);
    connection.on("data", () => void end({ code: null, reason: "killed" }));
  });
  // It could not take a connection for lack of memory. Readers try again.
  server.on("error", (error) => {
    if (systemCode(error) !== "ENOMEM") throw error;
  });
  await new Promise<void>((resolve) => server.listen(`${folder}/socket`, resolve));

  const { name = "" } = findUser() ?? {};
  const allEnv = { ...imageVariables(), HOME: findHome(), USER: name, LOGNAME: name, ...env };
  try {
    child = withHigherScore(() =>
      spawn("/bin/sh", ["-c", START, "sh", cwd, ...withOddVariables(argv, allEnv)], {
        cwd: "/",
        env: allEnv,
        uid: USER,
        gid: USER,
        // Starts a session, by which `killAll` finds what the command started.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch (error) {
    await fail(error);
    return;
  }
  const running = child;
  closed = new Promise((resolve) => running.on("close", resolve));
  child.stdout?.on("data", record(STDOUT));
  child.stderr?.on("data", record(STDERR));
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("error", () => {
      hasGap = true;
      endSoon();
    });
  }
  child.on("error", (error) => void fail(error));
  child.on("exit", (code, signal) => {
    // The same number that a shell gives.
    const number = code ?? 128 + (signal ? system.signals[signal] : 0);
    void end({ code: number, reason: "exited" });
  });
  const { pid } = child;
  if (pid !== undefined) {
    whenReady(() => {
      writeOnce(`${folder}/pid`, String(pid));
    });
  }
  // Looks from here, because with no process left, nothing that could end the command would start.
  setInterval(() => {
    if (countFreeProcesses() >= MIN_FREE_PROCESSES || isEnding) return;
    record(STDERR)(Buffer.from("The sandbox ran out of processes, so its commands were ended\n"));
    void end({ code: KILLED_CODE, reason: "exited" });
  }, 250);
  setTimeout(
    () => void end({ code: null, reason: "timed_out" }),
    Math.min(maxSeconds * 1000, MAX_TIMER_MS),
  );
}

function listProcesses() {
  return whenReady(() => readdirSync("/proc"))
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      try {
        const line = whenReady(() => readFileSync(`/proc/${name}/stat`, "utf8"));
        // The program's name comes before this, and may hold anything, including brackets.
        const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
        const [state, parent, , session] = fields;
        // A program whose first thread has ended also shows as a zombie, while others still run.
        const hasEnded = state === "Z" && Number(fields[17]) <= 1;
        return [{ pid: Number(name), hasEnded, parent: Number(parent), session: Number(session) }];
      } catch {
        return []; // It has just ended.
      }
    });
}

/**
 * Kills a command and all that it started. It finds them by parent and by session, so it misses a
 * process that left both before this began.
 */
async function killAll(first: number) {
  const sessions = new Set([first]);
  const stopped = new Set<number>();
  for (let tries = 0; tries < 200; tries++) {
    const processes = listProcesses();
    const found = new Set<number>();
    for (let before = -1; before !== found.size;) {
      before = found.size;
      for (const { pid, parent, session } of processes) {
        if (pid === first || sessions.has(session) || found.has(parent)) found.add(pid);
      }
    }
    const alive = processes.filter(({ pid, hasEnded }) => found.has(pid) && !hasEnded);
    if (alive.length === 0) return;
    // All of them stand still first, so that none can start another while the rest are killed.
    const isStill = alive.every(({ pid }) => stopped.has(pid));
    for (const { pid, session } of alive) {
      sessions.add(session);
      stopped.add(pid);
      try {
        process.kill(pid, isStill ? "SIGKILL" : "SIGSTOP");
      } catch {
        // It has just ended.
      }
    }
    await delay(10);
  }
}

/** How many more processes and threads the sandbox may have, if the system says. */
function countFreeProcesses(): number {
  // The second is where older systems keep it.
  for (const folder of ["/sys/fs/cgroup", "/sys/fs/cgroup/pids"]) {
    try {
      const [most, now] = ["max", "current"].map((name) =>
        Number(readFileSync(`${folder}/pids.${name}`, "utf8")),
      );
      if (most !== undefined && now !== undefined && most > 0) return most - now;
    } catch {
      // Not kept here.
    }
  }
  return Infinity;
}

/**
 * Waits until a command's supervisor is gone, and calls `onConnect` for each connection to it. A
 * connection can also fail or end because memory ran out, or because too many others are waiting.
 * So only the system's answer that nobody listens any more shows that the supervisor is gone.
 */
async function waitUntilUnwatched(id: string, onConnect: (connection: Socket) => void = () => {}) {
  for (;;) {
    const connection = connect(`${folderOf(id)}/socket`);
    let problem: unknown;
    connection.on("error", (error) => (problem = error));
    connection.on("connect", () => {
      onConnect(connection);
    });
    connection.resume();
    await new Promise((resolve) => connection.on("close", resolve));
    if (["ECONNREFUSED", "ENOENT"].includes(String(systemCode(problem)))) return;
    await delay(10);
  }
}

/** Ends a command whose supervisor died without saying how it ended, such as for lack of memory. */
async function endOrphan(id: string) {
  const folder = folderOf(id);
  if (existsSync(`${folder}/exit`)) return;
  if (existsSync(`${folder}/pid`)) await killAll(Number(readFileSync(`${folder}/pid`, "utf8")));
  rmSync(`${folder}/spare`, { force: true });
  recordExit(id, { code: null, reason: "killed" });
}

async function kill(id: string) {
  await waitUntilStarted(id);
  if (existsSync(`${folderOf(id)}/exit`)) return;
  await waitUntilUnwatched(id, (connection) => connection.write("kill"));
  await endOrphan(id);
}

/** Sends a command's output from a byte offset, then waits for more until the command ends. */
async function follow(id: string, afterByte: number) {
  // The harness keeps the input open for as long as it is reading.
  process.stdin.on("end", () => process.exit());
  process.stdin.on("error", () => process.exit());
  process.stdin.resume();

  await waitUntilStarted(id);
  const log = openSync(`${folderOf(id)}/log`, "r");
  let isGone = existsSync(`${folderOf(id)}/exit`);
  if (!isGone) {
    void waitUntilUnwatched(id).then(() => {
      isGone = true;
    });
  }

  const header = Buffer.alloc(HEADER_BYTES);
  let position = 0;
  let offset = 0;
  for (;;) {
    // Taken before reading, so that output written just before the end is not missed.
    const isLast = isGone;
    const { size } = fstatSync(log);
    while (position + HEADER_BYTES <= size) {
      const from = position;
      whenReady(() => readSync(log, header, 0, HEADER_BYTES, from));
      const length = header.readUInt32BE(1);
      const content = position + HEADER_BYTES;
      if (content + length > size) break;
      const skip = Math.max(0, afterByte - offset);
      if (skip < length) {
        const data = Buffer.alloc(length - skip);
        whenReady(() => readSync(log, data, 0, data.length, content + skip));
        answer(header.readUInt8(), data);
        // Lets the end of the input be noticed while there is a lot to send.
        await delay(0);
      }
      offset += length;
      position = content + length;
    }
    if (isLast) break;
    await delay(25);
  }
  await endOrphan(id);
  return JSON.parse(readFileSync(`${folderOf(id)}/exit`, "utf8")) as Exit;
}

/** Joins the harness to a port in the sandbox, which has no network that reaches outside it. */
async function relay(port: number) {
  actAsUser();
  for (const host of ["127.0.0.1", "::1"]) {
    const socket = connect({ port, host });
    const isOpen = await new Promise<boolean>((resolve) => {
      socket.once("connect", () => {
        resolve(true);
      });
      socket.once("error", () => {
        resolve(false);
      });
    });
    if (!isOpen) continue;
    socket.on("error", () => process.exit());
    // What the app sent last may still be waiting for a full pipe.
    socket.on("close", () => process.stdout.end(() => process.exit()));
    process.stdout.on("error", () => process.exit());
    // The page has gone. The app might keep its own side open for ever.
    process.stdin.on("end", () => process.exit());
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    return;
  }
  process.exit(1);
}

/** Whether a helper listens on this port, and not a command, because those never run as root. */
function isHelperOn(port: number): boolean {
  const address = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const listening = "0A";
  return readFileSync("/proc/net/tcp", "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .some((parts) => parts[1] === address && parts[3] === listening && parts[7] === "0");
}

/**
 * Passes every connection to this port on to the harness, where the egress proxy decides about it.
 * This is the only way out of the sandbox. All connections share the one pipe, as streams of HTTP/2.
 */
async function serveProxy(port: number) {
  const server = createServer({ allowHalfOpen: true });
  server.on("error", (error) => {
    if (systemCode(error) !== "EADDRINUSE") process.exit(1);
    if (!isHelperOn(port)) process.exit(PORT_TAKEN);
    // Another helper has the port, but its harness may have gone, or may never have answered.
    get({ port, host: "127.0.0.1", timeout: 5000 }, () => process.exit(PORT_IN_USE))
      .on("timeout", () => process.exit(1))
      .on("error", () => process.exit(1));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  actAsUser();

  const wire = Duplex.from({ readable: process.stdin, writable: process.stdout });
  const session = connectHttp2("http://harness", {
    createConnection: () => wire,
    maxSessionMemory: 64,
  });
  // The harness has gone. It starts another of these when it returns.
  session.on("error", () => process.exit(1));
  session.on("close", () => process.exit());
  session.on("connect", () => {
    session
      .request({ ":path": READY_PATH })
      .on("error", () => undefined)
      .resume();
  });
  server.on("connection", (socket) => {
    const stream = session.request({ ":method": "POST" }, { endStream: false });
    socket.on("error", () => {
      stream.close();
    });
    stream.on("error", () => socket.destroy());
    stream.on("close", () => socket.destroy());
    socket.pipe(stream).pipe(socket);
  });
}

const [, action, argument = "", afterByte] = process.argv;
if (action === "supervise") {
  await supervise(argument);
} else if (action === "relay") {
  await relay(Number(argument));
} else if (action === "serve-proxy") {
  await serveProxy(Number(argument));
} else {
  try {
    let result: unknown = null;
    if (action === "set-up") setUp();
    else if (action === "read-file") readFile();
    else if (action === "write-files") writeFiles();
    else if (action === "start") await start(argument);
    else if (action === "kill") await kill(argument);
    else if (action === "follow") result = await follow(argument, Number(afterByte));
    else throw new Error(`Unknown action ${String(action)}`);
    answerJson(DONE, result);
  } catch (error) {
    const code = error instanceof CodedError ? error.code : null;
    answerJson(ERROR, { code, message: error instanceof Error ? error.message : String(error) });
  }
  process.exit();
}
