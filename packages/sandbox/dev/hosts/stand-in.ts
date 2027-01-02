import { once } from "node:events";
import http from "node:http";
import { text } from "node:stream/consumers";

/** What reached the stand-in. It never holds the key, only whether it was the right one. */
export interface Arrival {
  hadKey: boolean;
  body: string;
  /** The host that the sandbox asked for, if the service sent the request here instead. */
  forwardedFrom?: string;
}

/**
 * Stands in for the model's API, and for a proxy of ours in front of it. It answers as many
 * requests with the right key as the limit allows, and refuses every other one.
 */
export class StandIn {
  readonly arrivals: Arrival[] = [];
  readonly #key: string;
  readonly #limit: number;
  readonly #server: http.Server;

  constructor(key: string, limit: number) {
    this.#key = key;
    this.#limit = limit;
    this.#server = http.createServer((request, response) => {
      text(request).then(
        (body) => {
          this.#answer(request, body, response);
        },
        () => response.destroy(),
      );
    });
  }

  async listen(port: number): Promise<number> {
    this.#server.listen(port, "127.0.0.1");
    await once(this.#server, "listening");
    const address = this.#server.address();
    return typeof address === "object" && address ? address.port : port;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  #answer(request: http.IncomingMessage, body: string, response: http.ServerResponse): void {
    const say = (status: number, words: string) => {
      response.writeHead(status, { "content-type": "text/plain" }).end(words);
    };
    if (request.method === "GET") {
      say(200, "ready");
      return;
    }
    const from = request.headers["vercel-forwarded-host"];
    const hadKey = request.headers["x-api-key"] === this.#key;
    this.arrivals.push({ hadKey, body, ...(typeof from === "string" && { forwardedFrom: from }) });
    // A request that the service sent here has no key yet. A proxy of ours would add it now.
    if (!hadKey && from === undefined) say(401, "no key");
    else if (this.arrivals.length > this.#limit) say(429, "over the limit");
    else say(200, `answered ${body}`);
  }
}
