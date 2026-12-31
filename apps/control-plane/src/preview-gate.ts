import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import type { PreviewUrl } from "@artisan/core";

export interface PreviewGate {
  /**
   * Lets browsers in to an app until it is gone, and returns where. The same id keeps its address,
   * also when the app's own has changed.
   */
  open(id: string, address: PreviewUrl, gone: AbortSignal): string;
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
/** The first would keep the app out of the frame. The others can make a browser send reports. */
const NOT_PASSED_BACK = ["x-frame-options", "report-to", "reporting-endpoints", "nel"];
/** For the same two reasons. */
const DIRECTIVES_NOT_PASSED_BACK = ["frame-ancestors", "report-uri", "report-to"];

/**
 * Stands between browsers and the apps in sandboxes, on this machine only. An agent wrote those
 * pages, so they must not reach anything of the person who looks at one.
 *
 * Each app gets a host name of its own that nobody can guess, such as `3f…9a.localhost`. To a browser
 * that is another site than the web app, with cookies and storage of its own. Every answer carries
 * a policy that keeps the page from connecting to anything but its own app.
 */
export async function startPreviewGate(origins: string[]): Promise<PreviewGate> {
  /** By the id of the app. */
  const doors = new Map<string, Door>();
  const open = new Set<Duplex>();

  const find = ({ headers }: IncomingMessage): Door | undefined => {
    const name = /^([0-9a-f]{32})\.localhost:\d+$/.exec(headers.host ?? "")?.[1];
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

  const server = createServer((req, res) => {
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
    const onward = pass(req, door, without(req.headers, HOP_BY_HOP));
    onward.on("response", (answer) => {
      const headers = without(answer.headers, [...HOP_BY_HOP, ...NOT_PASSED_BACK]);
      const own = policyOf(req.headers.host ?? "", origins);
      headers["content-security-policy"] = [own, ...cleanPolicies(answer)];
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    });
    onward.on("error", () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // A development server that restarts itself is back soon.
      res.setHeader("refresh", "2");
      refuse(res, 502, "The app is not answering. It may be restarting.");
    });
    res.on("close", () => onward.destroy());
    req.pipe(onward);
  });

  // Development servers tell the page about edits through a WebSocket.
  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    const end = () => socket.destroy();
    socket.on("error", end);
    const door = find(req);
    if (!door) {
      end();
      return;
    }
    const onward = pass(req, door, req.headers);
    onward.on("error", end).on("response", end);
    onward.on("upgrade", (answer, app, appHead) => {
      app.on("error", end).on("close", end);
      socket.on("close", () => app.destroy());
      const lines = [`HTTP/1.1 101 ${answer.statusMessage ?? ""}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) {
        lines.push(`${answer.rawHeaders[i] ?? ""}: ${answer.rawHeaders[i + 1] ?? ""}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      socket.write(appHead);
      app.write(head);
      socket.pipe(app).pipe(socket);
    });
    socket.on("close", () => onward.destroy());
    onward.end();
  });
  server.on("connection", (socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    open(id, address, gone) {
      for (const [old, door] of doors) if (!isOpen(door)) doors.delete(old);
      const name = doors.get(id)?.name ?? randomBytes(16).toString("hex");
      const expiresAt = Date.parse(address.expiresAt);
      doors.set(id, { name, target: new URL(address.url), expiresAt, gone });
      return `http://${name}.localhost:${String(port)}/`;
    },
    close() {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}

const isOpen = ({ expiresAt, gone }: Door) => expiresAt > Date.now() && !gone.aborted;

/** What a page may do. It can run any code of its own, but reach only the app that it came from. */
const policyOf = (host: string, origins: string[]): string =>
  [
    // Not every browser counts a WebSocket to the same place as 'self'.
    `default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ws://${host}`,
    "form-action 'self'",
    `frame-ancestors ${origins.length > 0 ? origins.join(" ") : "'none'"}`,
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
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(`${message}\n`);
};
