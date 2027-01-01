import https from "node:https";
import type { LookupFunction } from "node:net";
import { buffer } from "node:stream/consumers";

import type { Credential } from "./credentials.ts";
import { secretOf } from "./egress-proxy.ts";

/** Tests use these to put a server of their own in place of the API. */
export interface ApiAt {
  lookup?: LookupFunction;
  port?: number;
  ca?: string;
}

/** Without a status, nobody knows how far the API got. */
export interface ApiAnswer {
  status: number | undefined;
  body: string;
}

/** Sends a request of the harness's own to the model's API. Fails only if nothing was sent. */
export async function askApi(
  path: string,
  body: string,
  options: { credential: Credential; outside: ApiAt; maxMs: number },
): Promise<ApiAnswer> {
  const { credential, outside, maxMs } = options;
  const { host, header, scheme } = credential;
  const { lookup, port = 443, ca } = outside;
  const secret = await secretOf(credential);
  return new Promise((resolve, reject) => {
    let wasReached = false;
    const request = https.request({
      ...{ host, port, method: "POST", path, agent: false },
      headers: {
        ...{ "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        "anthropic-version": "2023-06-01",
        [header]: scheme ? `${scheme} ${secret}` : secret,
      },
      ...(lookup && { lookup }),
      ...(ca !== undefined && { ca }),
    });
    const timer = setTimeout(() => {
      request.destroy(new Error("It took too long"));
    }, maxMs);
    const fail = (error: Error) => {
      clearTimeout(timer);
      if (wasReached) resolve({ status: undefined, body: "" });
      else reject(error);
    };
    request.on("socket", (socket) => {
      socket.once("secureConnect", () => (wasReached = true));
    });
    request.on("error", fail);
    request.on("response", (response) => {
      buffer(response).then((content) => {
        clearTimeout(timer);
        resolve({ status: response.statusCode, body: content.toString("utf8") });
      }, fail);
    });
    request.end(body);
  });
}
