import { randomUUID } from "node:crypto";
import { lookup as systemLookup } from "node:dns";
import { mkdtempSync, rmSync } from "node:fs";
import http, {
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { performServerHandshake } from "node:http2";
import https from "node:https";
import {
  BlockList,
  connect,
  createServer,
  isIPv4,
  type LookupFunction,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, pipeline, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";

import {
  holdSecrets,
  limitRefusal,
  type ChargedTo,
  type LookupResult,
  type Lookups,
  type ModelLedger,
  type SandboxSpec,
} from "@artisan/core";

import type { Credential } from "./credentials.ts";
import {
  checkRequest,
  CostReader,
  RefusedRequest,
  toCount,
  withCount,
  type CheckedRequest,
  type Cost,
} from "./model-requests.ts";

/** Where the proxy listens inside a sandbox. Keep this the same as in docker-helper.ts. */
export const PROXY_PORT = 3128;
const MAX_CONNECTIONS = 256;
const NO_LIMIT = 2 ** 31;
/** What a sandbox is given in place of a key, for programs that refuse to start without one. */
const PLACEHOLDER = "added-by-the-egress-proxy";

/**
 * The largest request to a model, and the most that those which are not sent yet may hold in memory:
 * for one sandbox, so that it cannot stop the others, and for all of them.
 */
const MAX_REQUEST_BYTES = 32_000_000;
const MAX_SANDBOX_BYTES = 64_000_000;
const MAX_WAITING_BYTES = 256_000_000;
/** How long a request may take to arrive from a sandbox. */
const ARRIVAL_MS = 60_000;
/** How long the rest of a refused request is still accepted, so that its sender reads why. */
const DISCARD_MS = 5000;
/** The API's own status for having too much to do. */
const OVERLOADED = 529;
/** How long the API may take to count a prompt, once it has all of it. */
const COUNT_MS = 30_000;
/** How long an answer that nobody waits for may take to begin. */
const BEGIN_MS = 60_000;
/** A question is at most 500 characters. More than this is not even read for what is wrong with it. */
const MAX_QUESTION_BYTES = 10_000;
/** Where a program in the sandbox asks the harness to look something up. */
const LOOKUP_PATH = "/lookup";
/** Tells the agent's program where that is. */
const LOOKUP_VARIABLE = "ARTISAN_LOOKUP_URL";

type Network = SandboxSpec["network"];

export interface EgressProxyOptions {
  /** By the name that a `CredentialRef` uses. */
  credentials?: Record<string, Credential>;
  /** Where the cost of using the model is kept. Needed with any credential. */
  ledger?: ModelLedger;
  /** Answers questions about the world outside the repo, for sandboxes that may ask any. */
  lookups?: Lookups;
  /** Tests use these to put a server of their own in place of the internet. */
  outside?: { lookup?: LookupFunction; port?: number; ca?: string };
  /** How long a request to a model may take to arrive. */
  arrivalMs?: number;
  /** How long the API may take to count a prompt, once it has all of it. */
  countMs?: number;
  /** How long an answer that nobody waits for may take to begin. */
  beginMs?: number;
}

/**
 * Decides what leaves a sandbox. It runs in the harness, so keys are never anywhere else, and a
 * sandbox without a network reaches it only through a `wire` that its provider lays.
 *
 * A program in the sandbox can ask it for three things. One is an encrypted connection to a listed
 * host, in the way of any HTTPS proxy. Another is a request that needs a key, sent to
 * `/<name of the credential>/…` on the proxy itself, which passes it on with the key. The last is a
 * question, sent to `/lookup`, which the harness has answered by someone who cannot see the repo.
 */
export class EgressProxy {
  readonly #credentials: Map<string, Credential>;
  readonly #lookup: LookupFunction;
  readonly #port: number;
  readonly #agent: https.Agent;
  readonly #ledger: ModelLedger | undefined;
  readonly #lookups: Lookups | undefined;
  /** From all sandboxes together. */
  readonly #waiting = { bytes: 0 };
  readonly #arrivalMs: number;
  readonly #countMs: number;
  readonly #beginMs: number;

  constructor({
    credentials = {},
    ledger,
    lookups,
    outside = {},
    arrivalMs = ARRIVAL_MS,
    countMs = COUNT_MS,
    beginMs = BEGIN_MS,
  }: EgressProxyOptions = {}) {
    this.#arrivalMs = arrivalMs;
    this.#countMs = countMs;
    this.#beginMs = beginMs;
    if (!ledger && Object.keys(credentials).length > 0) {
      throw new Error("The egress proxy needs a ledger to use a credential");
    }
    this.#ledger = ledger;
    this.#lookups = lookups;
    this.#credentials = new Map(Object.entries(credentials));
    for (const [name, { host }] of this.#credentials) {
      if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`"${name}" cannot name a credential`);
      requireHost(host);
    }
    // Here, so that no key can be in use before it is removed from everything that is stored.
    for (const { value } of this.#credentials.values()) {
      if (typeof value === "string") holdSecrets([value]);
    }
    this.#lookup = outside.lookup ?? onlyPublic(systemLookup);
    this.#port = outside.port ?? 443;
    // Each request gets a new connection. An old one may break as a request is sent, and then nobody
    // knows whether that request will be charged.
    this.#agent = new https.Agent(outside.ca ? { ca: outside.ca } : {});
  }

  /** Fails if a sandbox could not be given this network, or would get more than it seems to. */
  check({ allowedHosts, injectedCredentials, lookupsFor }: Network): void {
    if (lookupsFor && !this.#lookups) throw new Error("The egress proxy cannot look things up");
    allowedHosts.forEach(requireHost);
    for (const { name, host, chargedTo } of injectedCredentials) {
      const credential = this.#credentials.get(name);
      if (!credential) throw new Error(`The egress proxy has no credential named "${name}"`);
      if (credential.host !== host) {
        throw new Error(`The credential "${name}" is for ${credential.host}, not for ${host}`);
      }
      if (!chargedTo) throw new Error(`Nothing says which attempt pays for using "${name}"`);
    }
    // Inside an encrypted connection the proxy could not see what is sent, or with whose key. That
    // matters just as much in a sandbox that is not given this one.
    for (const { host } of this.#credentials.values()) {
      if (!allowedHosts.includes(host)) continue;
      throw new Error(`${host} gets a credential, so it cannot be an allowed host too`);
    }
  }

  /** The variables that make ordinary programs in the sandbox use the proxy. */
  variables({ allowedHosts, injectedCredentials, lookupsFor }: Network): Record<string, string> {
    const url = `http://127.0.0.1:${String(PROXY_PORT)}`;
    const own = "localhost,127.0.0.1,::1";
    const variables = injectedCredentials.flatMap(({ name }) => {
      const names = this.#credentials.get(name)?.variables;
      if (!names) return [];
      return [
        [names.url, `${url}/${name}`],
        [names.key, PLACEHOLDER],
      ];
    });
    return {
      ...(allowedHosts.length > 0 && {
        ...{ HTTPS_PROXY: url, https_proxy: url, NO_PROXY: own, no_proxy: own },
      }),
      ...(lookupsFor && { [LOOKUP_VARIABLE]: `${url}${LOOKUP_PATH}` }),
      ...(Object.fromEntries(variables) as Record<string, string>),
    };
  }

  /**
   * Serves one sandbox. The wire carries HTTP/2, where each stream is one connection that a program
   * in the sandbox opened, because that keeps many apart without one holding up another. A stream
   * for `/ready` says that programs can connect from now on. Returns what ends it.
   */
  serve(wire: Duplex, network: Network, onReady = () => {}): () => void {
    const waiting = { bytes: 0 };
    const server = http.createServer((request, response) => {
      if (request.url === LOOKUP_PATH) this.#lookUp(request, response, network, waiting);
      else this.#addCredential(request, response, network, waiting);
    });
    server.on("connect", (request: IncomingMessage, client: Duplex, first: Buffer) => {
      this.#connect(request.url ?? "", client, first, network);
    });
    server.on("clientError", (_, client) => client.destroy());

    // Node's HTTP/2 can end the whole process when a stream that is not a socket breaks under it, so
    // it gets a socket of its own, in a folder that only this user can open.
    const isWindows = process.platform === "win32";
    const folder = isWindows ? undefined : mkdtempSync(join(tmpdir(), "artisan-"));
    const path = folder ? join(folder, "proxy") : `\\\\.\\pipe\\artisan-${randomUUID()}`;
    // Each end of that socket. An open sandbox must not keep the harness running, but a call that
    // still waits for it to be ready must.
    const ends: Socket[] = [];
    // Not an HTTP/2 server, because newer versions of Node end its connections when it stops listening.
    const listener = createServer((socket) => {
      stopListening();
      ends.push(socket);
      const session = performServerHandshake(socket, {
        settings: { maxConcurrentStreams: MAX_CONNECTIONS },
        maxSessionMemory: 64,
        // A connection broken off in the sandbox resets its stream. By default, a thousand of those
        // in a short time would end all the others too, and so would a hundred that were opened just
        // over the maximum. The limits protect servers from strangers.
        maxSessionRejectedStreams: NO_LIMIT,
        ...{ streamResetBurst: NO_LIMIT, streamResetRate: NO_LIMIT },
      });
      // Whoever laid the wire notices that it broke.
      session.on("error", stop).on("close", stop);
      session.on("stream", (stream, headers) => {
        stream.on("error", () => undefined);
        stream.respond();
        if (headers[":path"] === "/ready") {
          stream.end();
          for (const end of ends) end.unref();
          onReady();
          return;
        }
        server.emit("connection", asBytes(stream));
      });
    });
    const stopListening = () => {
      listener.close();
      if (folder) rmSync(folder, { recursive: true, force: true });
    };
    const stop = () => {
      for (const end of ends) end.destroy();
      wire.destroy();
      stopListening();
    };
    listener.on("error", stop);
    wire.on("error", stop).on("close", stop);
    listener.listen(path, () => {
      if (wire.destroyed) return;
      const socket = connect(path);
      ends.push(socket);
      socket.on("error", stop).on("close", stop);
      wire.pipe(socket).pipe(wire);
    });
    return stop;
  }

  #connect(target: string, client: Duplex, first: Buffer, { allowedHosts }: Network) {
    client.on("error", () => undefined);
    const [, host = ""] = /^([^:]+):443$/.exec(target.toLowerCase()) ?? [];
    if (!allowedHosts.includes(host)) {
      client.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n`);
      return;
    }
    const server = connect({ host, port: this.#port, lookup: this.#lookup, allowHalfOpen: true });
    const refuse = () => client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    const giveUp = () => server.destroy();
    server.once("error", refuse);
    client.once("close", giveUp);
    server.once("connect", () => {
      server.off("error", refuse);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      server.write(first);
      const end = (error: unknown) => {
        if (!error) return;
        client.destroy();
        server.destroy();
      };
      pipeline(client, server, end);
      pipeline(server, client, end);
    });
  }

  #lookUp(
    request: IncomingMessage,
    response: ServerResponse,
    { lookupsFor: chargedTo }: Network,
    waiting: Waiting,
  ) {
    const lookups = this.#lookups;
    if (!lookups || !chargedTo || request.method !== "POST") {
      sendError(response, 403, "This sandbox cannot have anything looked up");
      return;
    }
    const answer = async (): Promise<LookupResult> => {
      const { hold, release } = this.#holder(waiting);
      let content: Buffer;
      try {
        content = await this.#readBody(request, hold, MAX_QUESTION_BYTES);
      } finally {
        release();
      }
      return lookups.ask({ ...readQuestion(content), chargedTo });
    };
    answer().then(
      (result) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      },
      (error: unknown) => {
        if (error instanceof RefusedRequest) sendError(response, 400, error.message);
        else if (error instanceof NotNow) sendError(response, error.status, error.message);
        else {
          console.error("Could not look something up:", error);
          sendError(response, 503, "The harness could not look this up");
        }
      },
    );
  }

  /** Keeps count of what is in memory for a sandbox. `hold` says whether there was room. */
  #holder(waiting: Waiting) {
    let held = 0;
    const hold = (bytes: number) => {
      held += bytes;
      waiting.bytes += bytes;
      this.#waiting.bytes += bytes;
      return waiting.bytes <= MAX_SANDBOX_BYTES && this.#waiting.bytes <= MAX_WAITING_BYTES;
    };
    const release = () => {
      hold(-held);
    };
    return { hold, release };
  }

  #addCredential(
    request: IncomingMessage,
    response: ServerResponse,
    network: Network,
    waiting: Waiting,
  ) {
    const refuse = (status: number, message: string) => {
      sendError(response, status, message);
    };
    const [, name = "", path = "", query = ""] =
      /^\/([^/?]+)(\/[^?]*)(\?.*)?$/.exec(request.url ?? "") ?? [];
    const given = network.injectedCredentials.find((credential) => credential.name === name);
    const credential = given && this.#credentials.get(name);
    if (!given || !credential) {
      refuse(403, "The egress proxy allows only HTTPS to listed hosts");
      return;
    }
    if (!credential.requests.includes(`${request.method ?? ""} ${path}`)) {
      refuse(403, `The egress proxy does not add the "${name}" credential to this request`);
      return;
    }

    if (!["", "?beta=true"].includes(query)) {
      refuse(403, "The egress proxy does not allow these options in the address");
      return;
    }
    const { chargedTo } = given;
    if (!chargedTo) {
      refuse(403, "Nothing says which attempt pays for this request");
      return;
    }
    const isCount = path.endsWith("/count_tokens");
    void this.#askModel(request, response, {
      credential,
      path: path + query,
      ...{ isCount, chargedTo, waiting },
    }).catch((error: unknown) => {
      if (response.headersSent || response.destroyed) response.destroy();
      else if (error instanceof RefusedRequest) refuse(400, error.message);
      else if (error instanceof NotNow) refuse(error.status, error.message);
      else refuse(503, "The egress proxy could not note what this request may cost");
    });
  }

  /**
   * Notes the most that a request can cost, sends it, and replaces that with what it did cost. In
   * between, whatever ends this process leaves the highest cost in place.
   */
  async #askModel(
    request: IncomingMessage,
    response: ServerResponse,
    { waiting, ...call }: ModelCall,
  ): Promise<void> {
    const { hold, release } = this.#holder(waiting);
    try {
      const outgoing = await this.#sendToModel(
        await this.#readBody(request, hold),
        ...([request, response, call] as const),
      );
      if (!outgoing) release();
      // Until then the whole request is in memory, and the API may read it slowly.
      else outgoing.on("finish", release).on("close", release);
    } catch (error) {
      release();
      throw error;
    }
  }

  async #sendToModel(
    content: Buffer,
    request: IncomingMessage,
    response: ServerResponse,
    { credential, path, isCount, chargedTo }: Omit<ModelCall, "waiting">,
  ): Promise<ClientRequest | undefined> {
    const headers = forModel(request.headers);
    const checked = checkRequest(content, { isCount });
    // Before the cost is saved, because a sign-in that ended would leave it there.
    const secret = await secretOf(credential);
    const id = randomUUID();
    const ledger = isCount ? undefined : this.#ledger;
    const { body, isStream, ...priced } = ledger
      ? await this.#admit(ledger, id, checked, chargedTo, (body) =>
          this.#count(response, credential, secret, headers, body),
        )
      : checked;
    const end = (cost: Cost) => {
      // If this fails, the highest cost stays.
      ledger?.end(id, cost).catch((error: unknown) => {
        console.error("Could not save what a request to the model cost:", error);
      });
    };
    if (response.destroyed) {
      end({ microUsd: 0 });
      return undefined;
    }

    const { host } = credential;
    const outgoing = this.#ask(credential, secret, path, headers, body);
    let wasReached = false;
    outgoing.on("socket", (socket) => {
      socket.once("secureConnect", () => (wasReached = true));
    });
    let hasAnswer = false;
    outgoing.on("close", () => {
      if (!hasAnswer) end({ microUsd: wasReached ? priced.maxMicroUsd : 0 });
    });
    outgoing.on("error", () => {
      if (response.headersSent || response.destroyed) response.destroy();
      else sendError(response, 502, `The egress proxy could not reach ${host}`);
    });
    // Set if the answer will say what the prompt cost, and has not yet.
    let isInputUnknown = isStream && !isCount;
    outgoing.on("response", (answer) => {
      hasAnswer = true;
      const status = answer.statusCode ?? 502;
      let readCost = (): Cost => ({ microUsd: priced.maxMicroUsd });
      // The connection may close earlier, while the end of the answer still waits to be read here.
      answer.on("close", () => {
        end(readCost());
      });
      if (status === 200) {
        const reader = new CostReader(priced, answer.headers["content-type"]);
        answer.on("data", (piece: Buffer) => {
          reader.add(piece);
          if (!reader.hasStarted) return;
          isInputUnknown = false;
          if (response.destroyed) outgoing.destroy();
        });
        readCost = () => reader.cost(answer.readableEnded);
      } else if ((status >= 400 && status < 500) || status === OVERLOADED) {
        // Turned away before the model saw it. After other errors, it may have been at work.
        readCost = () => ({ microUsd: 0 });
      }
      if (status !== 200) isInputUnknown = false;
      if (response.destroyed) {
        if (isInputUnknown) answer.resume();
        else outgoing.destroy();
        return;
      }
      response.writeHead(status, forwarded(answer.headers));
      // Not with `pipeline`, which would end the answer together with the response.
      answer.pipe(response);
      answer.on("close", () => {
        if (!answer.readableEnded) response.destroy();
      });
      response.on("close", () => {
        if (isInputUnknown) answer.resume();
      });
    });
    response.on("close", () => {
      // Nobody is waiting for the answer any more, so it must not go on costing money. Its first
      // event is worth waiting for, because until then the whole prompt counts at its highest price.
      if (!isInputUnknown || !outgoing.writableFinished || outgoing.closed) {
        outgoing.destroy();
        return;
      }
      const timer = setTimeout(() => outgoing.destroy(), this.#beginMs);
      outgoing.on("close", () => {
        clearTimeout(timer);
      });
    });
    outgoing.end(body);
    return outgoing;
  }

  /** Every request to the API is made here, so that the key goes only to the credential's host. */
  #ask(
    { host, header, scheme }: Credential,
    secret: string,
    path: string,
    headers: IncomingHttpHeaders,
    body: string,
  ): ClientRequest {
    return https.request({
      ...{ host, port: this.#port, method: "POST", path },
      headers: {
        ...headers,
        ...{ host, [header]: scheme ? `${scheme} ${secret}` : secret },
        ...{ "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      agent: this.#agent,
      lookup: this.#lookup,
    });
  }

  /**
   * Saves a request that fits in what its attempt has left, and fails for any other. The size of a
   * prompt says little about its tokens, so one that seems not to fit is counted first.
   */
  async #admit(
    ledger: ModelLedger,
    id: string,
    checked: CheckedRequest,
    chargedTo: ChargedTo,
    count: (body: string) => Promise<number>,
  ): Promise<CheckedRequest> {
    const start = ({ model, maxMicroUsd }: CheckedRequest) =>
      ledger.start({ id, chargedTo, model, maxMicroUsd });
    let request = checked;
    let admission = await start(request);
    if (!admission.isAllowed && ["over_limit", "wait"].includes(admission.reason)) {
      request = withCount(request, await count(toCount(request)));
      admission = await start(request);
    }
    if (admission.isAllowed) return request;
    const { maxMicroUsd } = request;
    switch (admission.reason) {
      case "other_model":
        throw new RefusedRequest(`This attempt may not use the model ${request.model}`);
      case "ended":
        throw new RefusedRequest("This attempt has ended");
      case "wait":
        throw new NotNow(
          OVERLOADED,
          "Other requests of this attempt hold what is left of its limit",
        );
      case "over_limit":
        await ledger.refuse({ chargedTo, maxMicroUsd });
        throw new RefusedRequest(limitRefusal(maxMicroUsd, admission.leftMicroUsd));
    }
  }

  /** Has the API count a prompt, which costs nothing, for as long as someone waits for `response`. */
  #count(
    response: ServerResponse,
    credential: Credential,
    secret: string,
    headers: IncomingHttpHeaders,
    body: string,
  ): Promise<number> {
    const failed = () => new NotNow(OVERLOADED, "The egress proxy could not have this counted");
    return new Promise((resolve, reject) => {
      const path = "/v1/messages/count_tokens?beta=true";
      const outgoing = this.#ask(credential, secret, path, headers, body);
      limitTime(outgoing, Buffer.byteLength(body), this.#countMs);
      // Sending a large one can take minutes, and it stays in memory until then.
      const abandon = () => outgoing.destroy();
      response.on("close", abandon);
      if (response.destroyed) abandon();
      let hasAnswer = false;
      outgoing.on("error", () => {
        reject(failed());
      });
      outgoing.on("close", () => {
        response.off("close", abandon);
        // The end of an answer may still wait to be read.
        if (!hasAnswer) reject(failed());
      });
      outgoing.on("response", (answer) => {
        hasAnswer = true;
        text(answer).then(
          (content) => {
            // Something is wrong with the request, such as a prompt that is too long for the model.
            // Its sender has to know, and nothing says that the limit is used up.
            if (answer.statusCode === 400 || answer.statusCode === 413) {
              reject(new RefusedRequest(readMessage(content)));
              return;
            }
            const tokens = answer.statusCode === 200 ? readCount(content) : undefined;
            if (tokens === undefined) reject(failed());
            else resolve(tokens);
          },
          () => {
            reject(failed());
          },
        );
      });
      outgoing.end(body);
    });
  }

  /** The whole request has to be here before it can be checked. */
  async #readBody(
    request: IncomingMessage,
    hold: (bytes: number) => boolean,
    maxBytes = MAX_REQUEST_BYTES,
  ): Promise<Buffer> {
    const pieces: Buffer[] = [];
    let size = 0;
    let timer: NodeJS.Timeout | undefined;
    let add: (piece: Buffer) => void = () => undefined;
    try {
      // Not with `for await`, which ends the connection after an error, before anyone can say why.
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new NotNow(408, "The request took too long to reach the egress proxy"));
        }, this.#arrivalMs);
        add = (piece) => {
          size += piece.length;
          const hasRoom = hold(piece.length);
          if (size > maxBytes) {
            reject(new RefusedRequest("The request is too large for the egress proxy"));
          } else if (!hasRoom) {
            reject(new NotNow(OVERLOADED, "The egress proxy has too many large requests at once"));
          } else {
            pieces.push(piece);
          }
        };
        request.on("data", add).on("end", resolve).on("error", reject);
        request.on("close", () => {
          reject(new Error("The request was broken off"));
        });
      });
      return Buffer.concat(pieces);
    } finally {
      clearTimeout(timer);
      request.off("data", add);
    }
  }
}

/** Slower than most home connections, in bytes for each millisecond. This is 1 Mbit/s. */
const SLOWEST = 125;

/**
 * Ends a request that takes too long. `maxMs` is for the answer, and begins once all of the request
 * is on its way. Sending gets as long again, and more for a large one, which can take minutes.
 */
export function limitTime(request: ClientRequest, bytes: number, maxMs: number): void {
  const giveUp = () => {
    request.destroy(new Error("It took too long"));
  };
  let timer = setTimeout(giveUp, maxMs + bytes / SLOWEST);
  request.on("finish", () => {
    clearTimeout(timer);
    if (!request.closed) timer = setTimeout(giveUp, maxMs);
  });
  request.on("close", () => {
    clearTimeout(timer);
  });
}

/** Also makes sure that the secret is removed from whatever is stored, before it is first used. */
export async function secretOf({ value }: Credential): Promise<string> {
  if (typeof value === "string") {
    holdSecrets([value]);
    return value;
  }
  try {
    const secret = await value();
    holdSecrets([secret]);
    return secret;
  } catch (error) {
    console.error("Could not sign in to the model's API:", error);
    throw new NotNow(503, "The egress proxy could not sign in to the model's API");
  }
}

/** The key is the program's own, so that it can ask again after a lost answer. */
function readQuestion(content: Buffer): { idempotencyKey: string; question: string } {
  try {
    const { id, question } = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
    if (typeof question === "string" && typeof id === "string" && /^[\w-]{1,100}$/.test(id)) {
      return { idempotencyKey: id, question };
    }
  } catch {
    // Said below.
  }
  throw new RefusedRequest("This is not a question with an id");
}

function readCount(content: string): number | undefined {
  try {
    const { input_tokens: tokens } = JSON.parse(content) as { input_tokens?: unknown };
    return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? Number(tokens) : undefined;
  } catch {
    return undefined;
  }
}

function readMessage(content: string): string {
  try {
    const { error } = JSON.parse(content) as { error?: { message?: unknown } };
    if (typeof error?.message === "string") return error.message;
  } catch {
    // Said below.
  }
  return "The API could not count the tokens of this request";
}

/** How much of requests to the model is in memory, because it was not sent on yet. */
interface Waiting {
  bytes: number;
}

/** Trying the same request again may work. */
class NotNow extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface ModelCall {
  credential: Credential;
  path: string;
  isCount: boolean;
  chargedTo: ChargedTo;
  waiting: Waiting;
}

function sendError(response: ServerResponse, status: number, message: string) {
  const error = { type: "egress_proxy_error", message };
  const body = JSON.stringify({ type: "error", error });
  response.writeHead(status, {
    ...{ "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    connection: "close",
  });
  response.write(body);
  // Many programs send all of a request before they read an answer. If the connection closed under
  // them they would never see it, and would try the same again.
  const { req: request } = response;
  const timer = setTimeout(() => response.end(), DISCARD_MS);
  const end = () => {
    clearTimeout(timer);
    response.end();
  };
  if (request.readableEnded) end();
  else request.on("end", end).on("close", end).resume();
}

/** The API could otherwise be told to charge someone else, or to answer in a way we cannot read. */
function forModel(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const kept = Object.entries(forwarded(headers)).filter(
    ([name]) =>
      !["accept-encoding", "content-encoding", "content-length"].includes(name) &&
      (!name.startsWith("anthropic-") || ["anthropic-version", "anthropic-beta"].includes(name)),
  );
  return { ...Object.fromEntries(kept), "accept-encoding": "identity" };
}

/**
 * The same connection, but text written to it reaches the stream as bytes. Some versions of Node, such
 * as 22.18, 24.12 and 25.6, free text too early when HTTP/2 writes it together with bytes. What the sandbox
 * then receives is whatever else the harness has in its memory, which could be a key.
 */
export function asBytes(stream: Duplex): Duplex {
  const [near, far] = duplexPair();
  far.on("error", () => undefined).on("close", () => near.destroy());
  pipeline(stream, near, stream, () => far.destroy());
  return far;
}

/** Headers about one connection only, and those that say who is asking. */
const NOT_FORWARDED = new Set([
  ...["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "expect"],
  ...["host", "authorization", "x-api-key", "cookie", "set-cookie"],
]);

function forwarded(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const listed = new Set(headers.connection?.toLowerCase().split(/\s*,\s*/));
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !NOT_FORWARDED.has(name) && !name.startsWith("proxy-") && !listed.has(name),
    ),
  );
}

/** Whole names only, so that a list says exactly what can be reached. An IP address is not a name. */
function requireHost(host: string): void {
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  if (host.length <= 253 && new RegExp(`^(?:${label}\\.)+(?=[a-z])${label}$`).test(host)) return;
  throw new Error(`"${host}" is not a host that can be listed, such as registry.npmjs.org`);
}

const NOT_PUBLIC = new BlockList();
for (const range of [
  ...["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16"],
  ...["172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16"],
  ...["198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"],
]) {
  const [address = "", bits] = range.split("/");
  NOT_PUBLIC.addSubnet(address, Number(bits), "ipv4");
}
// Some of these hold an IPv4 address, which could be any of the above.
for (const [address, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
] as const) {
  NOT_PUBLIC.addSubnet(address, bits, "ipv6");
}
const PUBLIC_IPV6 = new BlockList();
PUBLIC_IPV6.addSubnet("2000::", 3, "ipv6");

/** Some networks without IPv4 give an IPv4 address this way, and pass on what is sent there. */
const HOLDS_IPV4 = new BlockList();
HOLDS_IPV4.addSubnet("64:ff9b::", 96, "ipv6");

export function isPublic(address: string): boolean {
  if (isIPv4(address)) return !NOT_PUBLIC.check(address, "ipv4");
  if (HOLDS_IPV4.check(address, "ipv6")) {
    // A URL always writes an address in the same way.
    const { hostname } = new URL(`http://[${address}]`);
    const [, high = "0", low = "0"] = /::(\w+):(\w+)\]$/.exec(hostname) ?? [];
    const [a, b] = [parseInt(high, 16), parseInt(low, 16)];
    return isPublic([a >> 8, a & 255, b >> 8, b & 255].join("."));
  }
  return PUBLIC_IPV6.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6");
}

/**
 * Fails for a name that leads to this machine or its own network, because whoever controls a listed
 * name could otherwise open those to the sandbox.
 */
export const onlyPublic =
  (lookup: LookupFunction): LookupFunction =>
  (host, options, callback) => {
    lookup(host, options, (error, address, family) => {
      // Then there is no address, whatever its type says.
      if (error) {
        callback(error, address, family);
        return;
      }
      const all = typeof address === "string" ? [address] : address.map((one) => one.address);
      if (all.every(isPublic)) callback(error, address, family);
      else callback(new Error(`${host} leads to an address that is not public`), "");
    });
  };
