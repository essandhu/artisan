import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { Duplex } from "node:stream";

import type { PreviewUrl } from "@artisan/core";

export interface PreviewGate {
  /**
   * Lets browsers in to an app until it is gone, and returns the name of its host. The same id keeps
   * its name, also when the app's own address has changed.
   */
  open(id: string, address: PreviewUrl, gone: AbortSignal): string;
  /** Answers a request that names an app. Returns false for any other, and leaves it alone. */
  answer(req: IncomingMessage, res: ServerResponse): boolean;
  /** Joins a WebSocket to the app that it names, or ends it. */
  join(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Ends every connection to an app. */
  close(): void;
}

interface Door {
  name: string;
  target: URL;
  expiresAt: number;
  gone: AbortSignal;
}

/** These are about one connection, and there are two here. */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"];
/**
 * The first would keep the app out of the frame. The policy does not cover what the others make a
 * browser do, which is to send reports or to connect ahead of time.
 */
const NOT_PASSED_BACK = [
  "x-frame-options",
  "content-security-policy-report-only",
  "report-to",
  "reporting-endpoints",
  "nel",
  "link",
  "speculation-rules",
  "connection-allowlist-report-only",
];
/**
 * The policy has no rule for WebRTC, for connecting ahead of time or for looking up names. This has,
 * in Chromium since version 152, and also counts for the frames that a page makes.
 * Without the last part it blocks every redirect, also one to the app itself.
 */
const OWN_SERVER_ONLY = "(response-origin); redirects=allow";
/**
 * For each answer that is not the app's. A page can show one in a frame of its own and act from
 * there, and then only the rules of that answer count.
 */
const NOTHING_ALLOWED = {
  "connection-allowlist": OWN_SERVER_ONLY,
  "content-security-policy": "default-src 'none'; form-action 'none'",
};
/** They keep the app out of the frame or send reports too. */
const DIRECTIVES_NOT_PASSED_BACK = ["frame-ancestors", "report-uri", "report-to"];

/** Where each app has the script that lets a person comment on an element of its page. */
const PICK_PATH = "/__artisan/pick.js";
/** After the page, where it needs no look at what the app wrote, and moves nothing in it. */
const PICK_TAG = `\n<script type="module" src="${PICK_PATH}"></script>`;
let pick: string | undefined;
const readPick = () =>
  (pick ??= stripTypeScriptTypes(
    readFileSync(new URL("./in-page/pick.ts", import.meta.url), "utf8"),
  ));
/** An answer from before would come without the script, or make one with it look unchanged. */
const ABOUT_OLD_ANSWERS = ["if-none-match", "if-modified-since"];
/** These are about the page as the app sent it. */
const ABOUT_UNCHANGED_PAGE = ["content-length", "etag", "last-modified", "accept-ranges"];

/** One of ours, whether or not there is still an app behind it. */
const NAME = /^([0-9a-f]{32})\.localhost(?::\d+)?$/;

/**
 * Stands between browsers and the apps in sandboxes. An agent wrote those pages, so they must not
 * reach anything of the person who looks at one.
 *
 * Each app gets a host name of its own that nobody can guess, such as `3f…9a.localhost`. To a browser
 * that is another site than the web app, with cookies and storage of its own. Every answer carries
 * a policy that keeps the page from connecting to anything but its own app.
 *
 * It shares the API's port, so that the web app knows the only port its frames may go to. On any
 * other, a page could find the provider's own way in to its app, where nothing adds the policy.
 */
export function createPreviewGate(origins: string[]): PreviewGate {
  /** By the id of the app. */
  const doors = new Map<string, Door>();
  /** Ends each connection under way. */
  const open = new Set<() => void>();
  const track = (stream: Duplex | ServerResponse) => {
    const end = () => stream.destroy();
    open.add(end);
    stream.on("close", () => open.delete(end));
  };

  const find = ({ headers }: IncomingMessage): Door | undefined => {
    const name = NAME.exec(headers.host ?? "")?.[1];
    return [...doors.values()].find((door) => door.name === name && isOpen(door));
  };

  /** The app sees the name that the browser used, as development servers allow any `.localhost`. */
  const pass = (req: IncomingMessage, { target }: Door, headers: IncomingHttpHeaders) =>
    request({
      host: target.hostname,
      port: target.port,
      method: req.method,
      path: req.url,
      headers,
    });

  function serve(req: IncomingMessage, res: ServerResponse): void {
    const door = find(req);
    if (!door) {
      refuse(res, 404, "There is no preview at this address, or its time is up.");
      return;
    }
    // A service worker could answer in place of the app, and leave the policy out.
    if (req.headers["service-worker"] !== undefined) {
      refuse(res, 403, "A preview cannot use service workers.");
      return;
    }
    if (req.url === PICK_PATH) {
      const headers = { ...NOTHING_ALLOWED, "content-type": "text/javascript; charset=utf-8" };
      res.writeHead(200, { ...headers, "cache-control": "no-store" }).end(readPick());
      return;
    }
    // Only what a browser opens as a page gets the script, and not what a page asks for itself.
    const isPage = /^(document|iframe|frame)$/.test(String(req.headers["sec-fetch-dest"]));
    const asked = without(req.headers, [...HOP_BY_HOP, ...(isPage ? ABOUT_OLD_ANSWERS : [])]);
    if (isPage) asked["accept-encoding"] = "identity";
    const onward = pass(req, door, asked);
    const fail = () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // A development server that restarts itself is back soon.
      res.setHeader("refresh", "2");
      refuse(res, 502, "The app is not answering. It may be restarting.");
    };
    onward.on("response", (answer) => {
      answer.on("error", () => res.destroy());
      if (isElsewhere(answer, req)) {
        refuse(res, 502, "The app redirects to another server, which a preview cannot open.");
        onward.destroy();
        return;
      }
      const takesScript =
        isPage &&
        /^text\/html\b/i.test(answer.headers["content-type"] ?? "") &&
        /^(identity)?$/i.test(answer.headers["content-encoding"] ?? "");
      const headers = without(answer.headers, [
        ...HOP_BY_HOP,
        ...NOT_PASSED_BACK,
        ...(takesScript ? ABOUT_UNCHANGED_PAGE : []),
      ]);
      if (takesScript) headers["cache-control"] = "no-store";
      const own = policyOf(req.headers.host ?? "", origins);
      headers["connection-allowlist"] = OWN_SERVER_ONLY;
      headers["content-security-policy"] = [own, ...cleanPolicies(answer)];
      try {
        // Node accepts more from the app than it lets us send, and throws. The app's own words for
        // the status are left out, because nobody sees them.
        res.writeHead(answer.statusCode ?? 0, headers);
      } catch {
        onward.destroy();
        fail();
        return;
      }
      // An app may keep a stream open for long before it has anything to say.
      res.flushHeaders();
      answer.pipe(res, { end: !takesScript });
      if (takesScript) answer.on("end", () => res.end(PICK_TAG));
    });
    onward.on("error", fail);
    // Such as when the app wants to change to another protocol that nobody asked for.
    onward.on("close", () => {
      if (!res.headersSent) fail();
    });
    res.on("close", () => onward.destroy());
    req.pipe(onward);
  }

  return {
    open(id, address, gone) {
      for (const [old, door] of doors) if (!isOpen(door)) doors.delete(old);
      const name = doors.get(id)?.name ?? randomBytes(16).toString("hex");
      const expiresAt = Date.parse(address.expiresAt);
      doors.set(id, { name, target: new URL(address.url), expiresAt, gone });
      return `${name}.localhost`;
    },
    answer(req, res) {
      if (!NAME.test(req.headers.host ?? "")) return false;
      track(res);
      try {
        serve(req, res);
      } catch {
        // Node's server takes some addresses that its client refuses to ask for.
        refuse(res, 400, "The app cannot be asked for this.");
      }
      return true;
    },
    // Development servers tell the page about edits through a WebSocket.
    join(req, socket, head) {
      track(socket);
      const end = () => socket.destroy();
      socket.on("error", end);
      const door = find(req);
      if (!door) {
        end();
        return;
      }
      try {
        const onward = pass(req, door, req.headers);
        onward.on("error", end).on("response", end);
        onward.on("upgrade", (answer, app, appHead) => {
          app.on("error", end).on("close", end);
          socket.on("close", () => app.destroy());
          const lines = ["HTTP/1.1 101 Switching Protocols"];
          for (let i = 0; i < answer.rawHeaders.length; i += 2) {
            lines.push(`${answer.rawHeaders[i] ?? ""}: ${answer.rawHeaders[i + 1] ?? ""}`);
          }
          socket.write(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
          socket.write(appHead);
          app.write(head);
          socket.pipe(app).pipe(socket);
        });
        socket.on("close", () => onward.destroy());
        onward.end();
      } catch {
        end();
      }
    },
    close() {
      for (const end of open) end();
    },
  };
}

const isOpen = ({ expiresAt, gone }: Door) => expiresAt > Date.now() && !gone.aborted;

/** Whether an answer sends the browser on to anything but the app that it came from. */
function isElsewhere({ statusCode = 0, headers }: IncomingMessage, req: IncomingMessage): boolean {
  if (statusCode < 300 || statusCode > 399 || headers.location === undefined) return false;
  const own = `http://${req.headers.host ?? ""}`;
  try {
    return new URL(headers.location, `${own}${req.url ?? ""}`).origin !== new URL(own).origin;
  } catch {
    return true;
  }
}

/** What a page may do. It can run any code of its own, but reach only the app that it came from. */
const policyOf = (host: string, origins: string[]): string =>
  [
    // Not every browser counts a WebSocket to the same place as 'self'.
    `default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ws://${host}`,
    "form-action 'self'",
    // An app can also frame a page of its own.
    `frame-ancestors ${["'self'", ...origins].join(" ")}`,
  ].join("; ");

/** The app's own policies still count, apart from what would break the preview. */
function cleanPolicies({ headersDistinct }: IncomingMessage): string[] {
  return (headersDistinct["content-security-policy"] ?? [])
    .flatMap((header) => header.split(","))
    .map((policy) =>
      policy
        .split(";")
        .map((directive) => directive.trim())
        .filter((directive) => {
          const [name = ""] = directive.toLowerCase().split(/\s/);
          return name !== "" && !DIRECTIVES_NOT_PASSED_BACK.includes(name);
        })
        .join("; "),
    )
    .filter((policy) => policy !== "");
}

const without = (headers: IncomingHttpHeaders, names: string[]): IncomingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name)));

const refuse = (res: ServerResponse, status: number, message: string) => {
  const headers = { ...NOTHING_ALLOWED, "content-type": "text/plain; charset=utf-8" };
  res.writeHead(status, headers).end(`${message}\n`);
};

/** Answers a request that could not be read, such as one with an address that is too long. */
export function refuseUnread(error: NodeJS.ErrnoException, socket: Duplex): void {
  if (error.code === "ECONNRESET" || !socket.writable) {
    socket.destroy();
    return;
  }
  const status = UNREAD[error.code ?? ""] ?? "400 Bad Request";
  const lines = Object.entries({ ...NOTHING_ALLOWED, connection: "close" });
  const head = [`HTTP/1.1 ${status}`, ...lines.map(([name, value]) => `${name}: ${value}`)];
  socket.end(`${head.join("\r\n")}\r\n\r\n`, () => socket.destroy());
}
/** As Node would answer them. */
const UNREAD: Record<string, string> = {
  HPE_HEADER_OVERFLOW: "431 Request Header Fields Too Large",
  HPE_CHUNK_EXTENSIONS_OVERFLOW: "413 Payload Too Large",
  ERR_HTTP_REQUEST_TIMEOUT: "408 Request Timeout",
};
