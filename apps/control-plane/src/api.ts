import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import {
  apiAddresses,
  commandSchemas,
  IMAGE_TYPES,
  MAX_UPLOAD_BYTES,
  type ApiAddresses,
  type PreviewState,
  type RunCommandName,
} from "@artisan/core";
import type { FeedItem, FeedPosition, Upload } from "@artisan/db";
import { z } from "zod";

import type { ControlPlane } from "./control-plane.ts";
import { createPreviewGate, refuseUnread } from "./preview-gate.ts";
import { plainText } from "./problem.ts";

export interface ApiOptions {
  plane: ControlPlane;
  /** Everything sent to this API is recorded as this person's doing, until there is sign-in. */
  userId: string;
  /** 0 picks a free port. */
  port: number;
  /** Where the web app is served from, such as `http://localhost:3000`. No other site may call. */
  origins?: string[];
  /** How often an open stream looks for new events. */
  pollMs?: number;
  /** How long closing waits for commands under way before it drops every connection. */
  closeGraceMs?: number;
}

export interface Api extends ApiAddresses {
  /** Ends open streams and waits a while for commands under way. Close this before the control plane. */
  close(): Promise<void>;
}

/** Room for a run's largest typed input, and for the largest upload. */
const MAX_BODY_BYTES = MAX_UPLOAD_BYTES;
/** An idle stream sends something this often, so that both ends notice a dead connection. */
const HEARTBEAT_MS = 15_000;
/** The longest wait before trying again to read events that could not be read. */
const MAX_RETRY_MS = 5000;
/** How long a browser waits before it connects again. */
const RECONNECT_MS = 1000;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Refusals that a person can do something about. The class of an error may not outlive DBOS. */
const REFUSALS: Record<string, [status: number, code: string]> = {
  UnknownRunError: [404, "unknown_run"],
  UnknownRepoError: [404, "unknown_repo"],
  IllegalRunEventError: [409, "not_allowed_now"],
  StaleBriefError: [409, "stale_brief"],
  NoBriefError: [404, "no_brief"],
  NoUploadError: [404, "no_upload"],
  OldBriefError: [409, "old_brief"],
  UnsupportedInputError: [400, "unsupported_input"],
  UnknownUploadError: [400, "unknown_upload"],
  MonthLimitError: [409, "month_limit"],
  SecretInIdError: [400, "invalid_request"],
  StaleRepoError: [409, "stale_repo"],
  BranchInUseError: [409, "branch_in_use"],
  RepoExistsError: [409, "repo_exists"],
  SecretInSettingsError: [400, "secret_in_settings"],
  HostWithKeyError: [400, "host_with_key"],
};

const isRefusal = (error: unknown): error is Error =>
  error instanceof Error && Object.hasOwn(REFUSALS, error.name);

/**
 * Serves the control plane's commands and its live events, on this machine only. There is no sign-in
 * yet, so what protects it is that other machines cannot connect and other websites are refused.
 */
export async function startApi(options: ApiOptions): Promise<Api> {
  const { plane, userId, origins = [], pollMs = 250, closeGraceMs = 5000 } = options;
  const closing = new AbortController();
  const gate = createPreviewGate(origins);

  /** Each command's key includes its run, so that a key used for two runs still acts on both. */
  const onRun: Record<
    RunCommandName,
    (runId: string, key: string, req: IncomingMessage) => Promise<void>
  > = {
    async approve(runId, key, req) {
      const { briefVersion, limits } = await readBody(req, commandSchemas.approve);
      await plane.approveRun(`${runId}/${key}`, { runId, userId, briefVersion, limits });
    },
    async brief(runId, key, req) {
      const edit = await readBody(req, commandSchemas.brief);
      await plane.editBrief(`${runId}/${key}`, { runId, userId, ...edit });
    },
    async messages(runId, key, req) {
      const message = await readBody(req, commandSchemas.messages);
      await plane.steerRun({ runId, userId, messageId: key, ...message });
    },
    async pause(runId, key, req) {
      await readBody(req, commandSchemas.pause);
      await plane.pauseRun(`${runId}/${key}`, { runId, userId });
    },
    async stop(runId, key, req) {
      await readBody(req, commandSchemas.stop);
      await plane.stopRun(`${runId}/${key}`, { runId, userId });
    },
    async resume(runId, key, req) {
      const body = await readBody(req, commandSchemas.resume);
      await plane.resumeRun(`${runId}/${key}`, { runId, userId, ...body });
    },
    async limits(runId, key, req) {
      const { limits } = await readBody(req, commandSchemas.limits);
      await plane.changeLimits(`${runId}/${key}`, { runId, userId, limits });
    },
  };
  const isRunCommand = (name: string): name is RunCommandName => Object.hasOwn(onRun, name);

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    refuseOtherSites(req, res, origins);
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    const [, first, id, name = "", ...rest] = pathname.split("/");
    const allow = (...methods: string[]) => {
      if (methods.includes(req.method ?? "")) return true;
      const method = methods.join(", ");
      if (req.method !== "OPTIONS") {
        res.setHeader("allow", method);
        throw new HttpError(405, "wrong_method", `This address takes only ${method}`);
      }
      // A browser asks this before it lets the web app send a command.
      res.setHeader("access-control-allow-methods", method);
      res.setHeader("access-control-allow-headers", "content-type, idempotency-key, last-event-id");
      res.writeHead(204).end();
      return false;
    };

    if (pathname === "/runs") {
      if (!allow("GET", "POST")) return;
      if (req.method === "GET") {
        const page = parse(pageSchema, Object.fromEntries(searchParams), "The address");
        sendJson(res, 200, await plane.listRuns(page));
        return;
      }
      const runId = readKey(req);
      const run = await readBody(req, commandSchemas.create);
      await plane.createRun({ runId, userId, ...run });
      sendJson(res, 201, { runId });
      return;
    }
    if (pathname === "/repos") {
      if (!allow("GET", "POST")) return;
      if (req.method === "GET") {
        sendJson(res, 200, await plane.listRepos());
        return;
      }
      const key = readKey(req);
      const added = await plane.addRepo(key, await readBody(req, commandSchemas.addRepo));
      sendJson(res, 201, { id: added });
      return;
    }
    if (first === "repos" && id !== undefined && name === "" && rest.length === 0) {
      if (!allow("GET", "POST")) return;
      const repoId = readRepoId(id);
      if (req.method === "GET") {
        sendJson(res, 200, await plane.readRepo(repoId));
        return;
      }
      const key = `${repoId}/${readKey(req)}`;
      const change = await readBody(req, commandSchemas.repoSettings);
      await plane.changeRepo(key, { repoId, ...change });
      res.writeHead(204).end();
      return;
    }
    if (pathname === "/uploads") {
      if (!allow("POST")) return;
      const id = readKey(req);
      const name = searchParams.get("name") ?? "";
      const content = await readBytes(req);
      sendJson(res, 201, await plane.upload({ id, name, content }));
      return;
    }
    if (pathname === "/month-limit") {
      if (!allow("GET", "POST")) return;
      if (req.method === "GET") {
        sendJson(res, 200, await plane.readMonth());
        return;
      }
      const key = readKey(req);
      const change = await readBody(req, commandSchemas.monthLimit);
      await plane.changeMonthLimit(key, { userId, ...change });
      res.writeHead(204).end();
      return;
    }
    if (first === "runs" && id !== undefined && rest.length === 0) {
      if (name === "events") {
        if (!allow("GET")) return;
        await stream(req, res, readRunId(id), searchParams.get("after"));
        return;
      }
      if (name === "preview") {
        // Not a GET, because it can start the app, and any website can make a browser send a GET. It
        // needs no key, because the app is started once for each agent, however often this is asked.
        if (!allow("POST")) return;
        const found = await plane.openPreview(readRunId(id));
        let answer: PreviewState;
        if (found.state === "ready") {
          const name = gate.open(found.id, found.address, found.gone);
          // On the port that the browser itself used, which is the one that the web app knows.
          const { port } = new URL(`http://${req.headers.host ?? ""}`);
          answer = { state: "ready", url: `http://${name}:${port || "80"}/` };
        } else {
          answer = found;
        }
        sendJson(res, 200, answer);
        return;
      }
      if (name === "brief") {
        if (!allow("GET", "POST")) return;
        if (req.method === "GET") {
          sendJson(res, 200, await plane.readBrief(readRunId(id)));
          return;
        }
      }
      if (isRunCommand(name)) {
        if (!allow("POST")) return;
        await onRun[name](readRunId(id), readKey(req), req);
        res.writeHead(204).end();
        return;
      }
    }
    const [uploadId, ...more] = rest;
    if (first === "runs" && name === "uploads" && uploadId !== undefined && more.length === 0) {
      if (!allow("GET")) return;
      sendUpload(res, await plane.readUpload(readRunId(id ?? ""), readUploadId(uploadId)));
      return;
    }
    throw new HttpError(404, "unknown_address", "There is nothing at this address");
  }

  /**
   * Sends every event after the last one the client has, and then each new one, with what agents
   * wrote in its place among them. The id of each is its position, and a browser sends back the last
   * id it saw when it connects again. Nothing can turn up late at an earlier position, because
   * writers to a run take turns, so reading on from there neither misses nor repeats anything.
   *
   * What agents wrote has the event name `text`, so that a client which wants only the run's events
   * gets no others.
   *
   * While events cannot be read, the stream stays open and keeps trying. A browser gives up for good
   * on an answer other than 200, so ending the stream or refusing it could stop the live view.
   *
   * Once the run is over, the stream ends, and 204 tells a browser not to connect again. Browsers
   * open at most six connections to one address, so a stream without a use must not keep one.
   */
  async function stream(
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
    after: string | null,
  ): Promise<void> {
    const gone = new AbortController();
    res.once("close", () => {
      gone.abort();
    });
    const signal = AbortSignal.any([gone.signal, closing.signal]);
    // The header is newer than the address, which stays the same when a browser reconnects.
    let position = readPosition(req.headers["last-event-id"] ?? after ?? "0");
    let failures = 0;
    const read = async () => {
      try {
        const found = await plane.readFeed(runId, position);
        failures = 0;
        return found;
      } catch (error) {
        if (isRefusal(error)) throw error;
        if (failures++ === 0) logError(error);
        return { items: [], isOver: false };
      }
    };
    let { items, isOver } = await read();
    if (isOver && items.length === 0) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
    });
    res.write(`retry: ${String(RECONNECT_MS)}\n\n`);

    let sentAt = Date.now();
    try {
      for (;;) {
        for (const item of items) {
          signal.throwIfAborted();
          position = positionOf(item);
          sentAt = Date.now();
          // A slow client is waited for, so that its events do not pile up in memory.
          if (!res.write(toMessage(item))) {
            await once(res, "drain", { signal });
          }
        }
        if (isOver) break;
        if (Date.now() - sentAt >= HEARTBEAT_MS) {
          sentAt = Date.now();
          res.write(": still connected\n\n");
        }
        const wait = Math.min(MAX_RETRY_MS, pollMs * 2 ** Math.min(failures, 10));
        await delay(Math.max(pollMs, wait), undefined, { signal });
        ({ items, isOver } = await read());
      }
    } catch (error) {
      // If the run turned out not to exist, the client connects again and is told so.
      if (!signal.aborted && !isRefusal(error)) logError(error);
    }
    res.end();
  }

  /** Connections that have not asked for anything. Browsers open some ahead of time. */
  const unused = new Set<Socket>();
  const server = createServer((req, res) => {
    unused.delete(req.socket);
    res.once("finish", () => {
      // Closing drops only the connections that are idle at that moment. This one becomes idle later.
      setImmediate(() => {
        if (closing.signal.aborted) server.closeIdleConnections();
      });
    });
    if (gate.answer(req, res)) return;
    answer(req, res).catch((error: unknown) => {
      const { status, code, message } = toHttpError(error);
      // Whatever is left of a request that was refused half way is not read.
      if (!req.complete) res.setHeader("connection", "close");
      sendJson(res, status, { error: { code, message } });
    });
  });
  // Nobody can tell whether these were meant for a preview.
  server.on("clientError", refuseUnread);
  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    unused.delete(req.socket);
    gate.join(req, socket, head);
  });
  server.on("connection", (socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });
  server.listen(options.port, "127.0.0.1");
  await once(server, "listening");

  return {
    ...apiAddresses((server.address() as AddressInfo).port),
    async close() {
      closing.abort();
      gate.close();
      for (const socket of unused) socket.destroy();
      // A client that stopped reading, or never finishes its request, would hold this up for ever.
      const timer = setTimeout(() => {
        server.closeAllConnections();
      }, closeGraceMs);
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      clearTimeout(timer);
    },
  };
}

/**
 * Any website open in the person's browser can send requests to this machine. One that uses a name
 * of its own for this address is refused by that name, and any other by its origin.
 */
function refuseOtherSites(req: IncomingMessage, res: ServerResponse, origins: string[]) {
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? "")) {
    throw new HttpError(403, "wrong_host", "This server answers only to localhost");
  }
  const { origin } = req.headers;
  if (origin === undefined) return;
  res.setHeader("vary", "origin");
  if (!origins.includes(origin)) {
    throw new HttpError(403, "wrong_origin", "This website may not use the control plane");
  }
  res.setHeader("access-control-allow-origin", origin);
}

const keySchema = z.uuid();
const pageSchema = z.strictObject({
  limit: z.coerce.number().pipe(z.int().min(1).max(100)).default(50),
  before: z.exactOptional(z.uuid()),
});
const repoIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\0]+$/);
/** `12` is right after event 12, and `12-3` is after the third chunk of text that follows it. */
const positionSchema = z
  .string()
  .regex(/^\d{1,10}(-\d{1,10})?$/)
  .transform((id) => {
    const [seq, part = 0] = id.split("-").map(Number);
    return { seq, part };
  })
  .pipe(z.object({ seq: z.int32(), part: z.int32() }));

const positionOf = (item: FeedItem): FeedPosition =>
  "event" in item
    ? { seq: item.event.seq, part: 0 }
    : { seq: item.text.afterSeq, part: item.text.part };

function toMessage(item: FeedItem): string {
  const { seq, part } = positionOf(item);
  return "event" in item
    ? `id: ${String(seq)}\ndata: ${JSON.stringify(item.event)}\n\n`
    : `id: ${String(seq)}-${String(part)}\nevent: text\ndata: ${JSON.stringify(item.text)}\n\n`;
}

function parse<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new HttpError(400, "invalid_request", `${what}: ${z.prettifyError(parsed.error)}`);
}

/**
 * Requiring this header also makes browsers ask first before another site may send a command. An id
 * of this shape cannot hold anything a person typed, so it is safe to store as it is.
 */
const readKey = (req: IncomingMessage): string =>
  parse(keySchema, req.headers["idempotency-key"], "The Idempotency-Key header");
const readRunId = (id: string): string => parse(keySchema, id, "The run's id");
const readUploadId = (id: string): string => parse(keySchema, id, "The upload's id");
/** It holds a slash, so it is encoded in an address. */
const readRepoId = (encoded: string): string => {
  let id = "";
  try {
    id = decodeURIComponent(encoded);
  } catch {
    // It stays empty, and is refused.
  }
  return parse(repoIdSchema, id, "The repo's id");
};
const readPosition = (id: unknown): FeedPosition =>
  parse(positionSchema, id, "The last event seen");

async function readBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop must not close the connection, because the answer still has to go out.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "The request is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody<T extends z.ZodType>(req: IncomingMessage, schema: T): Promise<z.infer<T>> {
  const bytes = await readBytes(req);
  let body: unknown = {};
  if (bytes.length > 0) {
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new HttpError(400, "invalid_request", "The body must be JSON");
    }
  }
  return parse(schema, body, "The body");
}

function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (isRefusal(error)) {
    const [status, code] = REFUSALS[error.name] ?? [500, "internal_error"];
    return new HttpError(status, code, error.message);
  }
  logError(error);
  return new HttpError(500, "internal_error", "Something went wrong. The server's log says what.");
}

const logError = (error: unknown) => {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error("The API failed:", plainText(text, 5000));
};

/**
 * Someone else may have made the file, so a browser must neither run it nor guess what it is. Only
 * the web app can show it inside a page, because it asks in a way that names where it is from.
 */
function sendUpload(res: ServerResponse, { name, mediaType, content }: Upload) {
  const isImage = IMAGE_TYPES.includes(mediaType);
  const how = isImage ? "inline" : "attachment";
  res
    .writeHead(200, {
      "content-type": mediaType === "text/plain" ? "text/plain; charset=utf-8" : mediaType,
      "content-disposition": `${how}; filename*=UTF-8''${encodeName(name)}`,
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
      // It never changes, because a run keeps what it was given.
      "cache-control": "private, max-age=3600, immutable",
    })
    .end(content);
}

/** `encodeURIComponent` leaves these, which mean something else in a header. */
const encodeName = (name: string) =>
  encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (one) => `%${one.charCodeAt(0).toString(16).toUpperCase()}`,
  );

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
