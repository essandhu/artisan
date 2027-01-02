import { once } from "node:events";
import { createServer, type Server } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { json } from "node:stream/consumers";

import { makeCertificate } from "../../sandbox/test/certificate.ts";

export type Part =
  { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: object };
export type Answer =
  | Part[]
  | Promise<Part[]>
  | { status: number; message: string }
  /** To whoever looks things up, as the API sends it. */
  | { found: unknown[]; usage: object };
export interface SeenRequest {
  model: string;
  max_tokens: number;
  messages: { role: string; content: unknown }[];
  tools?: { name: string }[];
}

export const says = (text: string): Part => ({ type: "text", text });
export const runs = (id: string, command: string): Part => ({
  ...{ type: "tool_use", id, name: "Bash" },
  input: { command },
});

/** Stands in for the Messages API, and gives a fixed answer to each request. No model is involved. */
export class PretendApi {
  readonly #server: Server;
  readonly #cert: string;
  /** What to answer next. Without any left, it says that there is nothing more to do. */
  answers: Answer[] = [];
  readonly requests: SeenRequest[] = [];
  readonly keys: unknown[] = [];
  /** What it says that each answer used. */
  usage = { input_tokens: 1000, output_tokens: 100 };

  private constructor(made: { key: string; cert: string }) {
    this.#cert = made.cert;
    this.#server = createServer(made, (request, response) => {
      void (async () => {
        const body = (await json(request)) as SeenRequest & { stream?: boolean };
        if (request.url?.includes("count_tokens")) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ input_tokens: 5000 }));
          return;
        }
        this.requests.push(body);
        this.keys.push(request.headers["x-api-key"]);
        const answer = await (this.answers.shift() ?? [says("Nothing more to do.")]);
        if ("found" in answer) {
          response.writeHead(200, { "content-type": "application/json" });
          const { found: content, usage } = answer;
          response.end(
            JSON.stringify({ type: "message", stop_reason: "end_turn", content, usage }),
          );
          return;
        }
        if (!Array.isArray(answer)) {
          response.writeHead(answer.status, { "content-type": "application/json" });
          const error = { type: "invalid_request_error", message: answer.message };
          response.end(JSON.stringify({ type: "error", error }));
          return;
        }
        // An agent streams its answers, and the writer of a brief does not.
        if (!body.stream) {
          response.writeHead(200, { "content-type": "application/json" });
          const content = { content: answer, stop_reason: "end_turn", usage: this.usage };
          response.end(JSON.stringify({ type: "message", model: body.model, ...content }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of toEvents(body.model, answer, this.usage)) {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
      })();
    });
  }

  static async start(): Promise<PretendApi> {
    const api = new PretendApi(await makeCertificate(["api.anthropic.com"]));
    await once(api.#server.listen(0, "127.0.0.1"), "listening");
    return api;
  }

  /** For the egress proxy, so that it finds this in place of the internet. */
  get outside(): { lookup: LookupFunction; port: number; ca: string } {
    const lookup: LookupFunction = (_host, { all }, callback) => {
      if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      else callback(null, "127.0.0.1", 4);
    };
    return { lookup, port: (this.#server.address() as AddressInfo).port, ca: this.#cert };
  }

  reset(): void {
    this.answers = [];
    this.requests.length = 0;
    this.keys.length = 0;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

let count = 0;
function* toEvents(
  model: string,
  parts: Part[],
  used: PretendApi["usage"],
): Generator<{ type: string }> {
  const usage = {
    ...used,
    ...{ cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
  const message = {
    ...{ id: `msg_${String(++count)}`, type: "message", role: "assistant", model, content: [] },
    ...{ stop_reason: null, stop_sequence: null, usage },
  };
  yield { type: "message_start", message } as { type: string };
  for (const [index, part] of parts.entries()) {
    const isText = part.type === "text";
    const content_block = isText ? { ...part, text: "" } : { ...part, input: {} };
    yield { type: "content_block_start", index, content_block } as { type: string };
    const pieces = isText
      ? (part.text.match(/[^]{1,8}/gu) ?? []).map((text) => ({ type: "text_delta", text }))
      : [{ type: "input_json_delta", partial_json: JSON.stringify(part.input) }];
    for (const delta of pieces) {
      yield { type: "content_block_delta", index, delta } as { type: string };
    }
    yield { type: "content_block_stop", index } as { type: string };
  }
  const stop_reason = parts.some(({ type }) => type === "tool_use") ? "tool_use" : "end_turn";
  const delta = { stop_reason, stop_sequence: null };
  yield { type: "message_delta", delta, usage: { output_tokens: used.output_tokens } } as {
    type: string;
  };
  yield { type: "message_stop" };
}
