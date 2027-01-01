import {
  isLimitRefusal,
  removeSecrets,
  SecretStream,
  type ActionKind,
  type AgentEvent,
  type AttemptFailure,
  type TokenCounts,
} from "@artisan/core";
import { z } from "zod";

type WithoutSeq<E> = E extends AgentEvent ? Omit<E, "seq"> : never;
export type AgentNews = WithoutSeq<AgentEvent>;
type Finished = Extract<AgentNews, { type: "finished" }>;

/** The tool that `in-sandbox.ts` gives the agent, as the SDK names it. */
export const ASK_TOOL = "mcp__artisan__ask_person";
/** The harness records what is looked up itself, with more than the agent knows. */
const LOOKUP_TOOL = "mcp__artisan__look_up";
const MAX_TEXT = 20_000;
const MAX_ID = 200;
const MAX_SUMMARY = 500;
const MAX_QUESTION = 5000;
const MAX_MESSAGE = 2000;
/** Where `in-sandbox.ts` cuts each value of an action's input. */
const MAX_INPUT = 1000;

const amount = z.number().nonnegative().catch(0);
const words = z.string().catch("");
const block = z.union([
  z.object({ type: z.literal("text"), text: words }),
  z.object({ type: z.literal("thinking"), thinking: words }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string().min(1).max(MAX_ID),
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()).catch({}),
  }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    is_error: z.boolean().catch(false),
  }),
  z.unknown().transform(() => ({ type: "other" as const })),
]);
const message = z.object({ content: z.array(block) });
const resultSchema = z.object({
  type: z.literal("result"),
  is_error: z.boolean(),
  result: words,
  errors: z.array(z.string()).catch([]),
  terminal_reason: words,
  startup_failure_reason: words,
  api_error_status: z.number().nullable().catch(null),
  model_usage_since_last_result: z
    .record(
      z.string(),
      z.object({
        inputTokens: amount,
        outputTokens: amount,
        cacheReadInputTokens: amount,
        cacheCreationInputTokens: amount,
        costUSD: amount,
      }),
    )
    .catch({}),
});
type Result = z.infer<typeof resultSchema>;

/** What `in-sandbox.ts` prints: some of the SDK's messages, and two kinds of its own. */
const lineSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stream_event"),
    event: z.union([
      z.object({ type: z.literal("message_start") }),
      z.object({
        type: z.literal("content_block_delta"),
        delta: z.union([z.object({ text: z.string() }), z.object({ thinking: z.string() })]),
      }),
    ]),
  }),
  z.object({ type: z.literal("assistant"), message, error: z.string().optional() }),
  z.object({ type: z.literal("user"), message }),
  resultSchema,
  z.object({ type: z.literal("received"), messageId: z.string().min(1).max(MAX_ID) }),
  z.object({
    type: z.literal("end"),
    stopped: z.enum(["pause", "stop", "limit_reached"]).optional(),
    error: z.string().optional(),
    /** Whether the agent was to go on from a transcript, and had one. */
    resume: z.enum(["tried", "missing"]).optional(),
  }),
]);
type End = Extract<z.infer<typeof lineSchema>, { type: "end" }>;

/** Only what Postgres can store, and never half a character at the end. */
const clean = (text: string, maxLength = Infinity) => {
  const plain = text.replaceAll("\0", "").toWellFormed();
  return plain.length <= maxLength
    ? plain
    : plain.slice(0, maxLength).replace(/[\ud800-\udbff]$/, "");
};
/** Secrets go before the text is cut, because half of one no longer looks like one. */
const cleanAndCut = (text: string, maxLength: number) =>
  clean(removeSecrets(clean(text)), maxLength);
const fail = (code: AttemptFailure["code"], text: string): Finished => ({
  type: "finished",
  outcome: "failed",
  failure: { code, message: cleanAndCut(text.trim(), MAX_MESSAGE) || "The agent did not say why." },
});

/**
 * Turns what the program in a sandbox prints about one agent into its events. The same lines always
 * give the same events, so that they can be read again from the start. Lines that make no sense are
 * passed over, because anything in the sandbox could have written them.
 */
export class AgentReport {
  /** Whether the agent's last text still needs a new line. */
  #isLineOpen = false;
  /** Whether the message that is being written came in pieces so far. */
  #cameInPieces = false;
  readonly #seenActions = new Set<string>();
  readonly #openActions = new Set<string>();
  readonly #questions: string[] = [];
  #usd = 0;
  readonly #tokens: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  #last: Result | undefined;
  /** What the SDK calls the last error that the API gave. */
  #apiError = "";
  #hasAnswer = false;
  #isOver = false;

  read(line: string): AgentNews[] {
    if (this.#isOver) return [];
    const parsed = lineSchema.safeParse(parse(line));
    if (!parsed.success) return [];
    const item = parsed.data;
    switch (item.type) {
      case "stream_event": {
        if (item.event.type === "message_start") {
          this.#cameInPieces = false;
          return this.#endLine();
        }
        const { delta } = item.event;
        this.#cameInPieces = true;
        return this.#write("text" in delta ? delta.text : delta.thinking);
      }
      case "assistant":
        if (item.error !== undefined) {
          this.#apiError = item.error;
          return [];
        }
        this.#hasAnswer = true;
        return item.message.content.flatMap((part) => {
          if (part.type === "text") return this.#endBlock(part.text);
          if (part.type === "thinking") return this.#endBlock(part.thinking);
          return part.type === "tool_use" ? this.#begin(part) : [];
        });
      case "user":
        return item.message.content.flatMap((part) =>
          part.type === "tool_result" ? this.#finish(part.tool_use_id, part.is_error) : [],
        );
      case "result":
        this.#last = item;
        return [...this.#endLine(), ...this.#addUsage(item)];
      case "received":
        // It cannot answer a question, because people see those only once the agent has ended.
        return [{ type: "steer_received", messageId: clean(item.messageId) }];
      case "end":
        return this.#end(this.#howItEnded(item));
    }
  }

  /** For a program that ended without a last line. */
  exited(reason: "exited" | "killed" | "timed_out", errors: string): AgentNews[] {
    if (this.#isOver) return [];
    if (reason === "timed_out") return this.#end({ type: "finished", outcome: "limit_reached" });
    if (reason === "killed") return this.#end({ type: "finished", outcome: "interrupted" });
    return this.#end(fail("other", `The agent's program ended early. ${errors}`));
  }

  #write(text: string): AgentNews[] {
    const plain = clean(text);
    if (plain === "") return [];
    this.#isLineOpen = !plain.endsWith("\n");
    const news: AgentNews[] = [];
    for (let rest = plain; rest !== "";) {
      const piece = clean(rest, MAX_TEXT);
      news.push({ type: "text", text: piece });
      rest = rest.slice(piece.length);
    }
    return news;
  }

  #endLine(): AgentNews[] {
    return this.#isLineOpen ? this.#write("\n") : [];
  }

  #endBlock(whole: string): AgentNews[] {
    const news = this.#cameInPieces ? [] : this.#write(whole);
    this.#cameInPieces = false;
    return [...news, ...this.#endLine()];
  }

  #begin({ id, name, input }: { id: string; name: string; input: Record<string, unknown> }) {
    const actionId = clean(id);
    const line = this.#endLine();
    if (name === ASK_TOOL) {
      const { question } = input;
      const asked = typeof question === "string" ? clean(question).trim() : "";
      if (asked !== "") this.#questions.push(asked);
      return line;
    }
    if (name === LOOKUP_TOOL) return line;
    if (actionId === "" || this.#seenActions.has(actionId)) return line;
    this.#seenActions.add(actionId);
    this.#openActions.add(actionId);
    return [...line, { type: "action_started" as const, actionId, ...describe(name, input) }];
  }

  #finish(id: string, isError: boolean): AgentNews[] {
    const actionId = clean(id);
    if (!this.#openActions.delete(actionId)) return [];
    return [{ type: "action_finished", actionId, outcome: isError ? "error" : "ok" }];
  }

  #addUsage({ model_usage_since_last_result: models }: Result): AgentNews[] {
    const used = Object.values(models);
    if (used.length === 0) return [];
    for (const model of used) {
      this.#usd += model.costUSD;
      this.#tokens.input += Math.round(model.inputTokens);
      this.#tokens.output += Math.round(model.outputTokens);
      this.#tokens.cacheRead += Math.round(model.cacheReadInputTokens);
      this.#tokens.cacheWrite += Math.round(model.cacheCreationInputTokens);
    }
    const totalMicroUsd = Math.ceil(Number((this.#usd * 1_000_000).toFixed(3)));
    const counts = [totalMicroUsd, ...Object.values(this.#tokens)];
    if (!counts.every(Number.isSafeInteger)) return [];
    return [{ type: "usage", totalMicroUsd, tokens: { ...this.#tokens } }];
  }

  #end(finished: Finished): AgentNews[] {
    this.#isOver = true;
    const open = [...this.#openActions].flatMap((id) => this.#finish(id, true));
    return [...this.#endLine(), ...open, finished];
  }

  #howItEnded({ stopped, error, resume }: End): Finished {
    const last = this.#last;
    const why = [last?.result, ...(last?.errors ?? []), error].filter(Boolean).join(" ");
    if (last?.is_error && isLimitRefusal(why))
      return { type: "finished", outcome: "limit_reached" };
    if (stopped) {
      const outcome = stopped === "limit_reached" ? "limit_reached" : "interrupted";
      return { type: "finished", outcome };
    }
    if (resume === "missing") {
      return fail("resume_failed", "This run has no such transcript to go on from.");
    }
    if (last?.startup_failure_reason.startsWith("resume_")) return fail("resume_failed", why);
    if (last?.is_error) return this.#explain(last, why, resume === "tried");
    if (!last || error !== undefined) return fail("other", why);
    if (this.#questions.length === 0) return { type: "finished", outcome: "completed" };
    const question = cleanAndCut(this.#questions.join("\n\n"), MAX_QUESTION);
    return { type: "finished", outcome: "needs_input", question };
  }

  #explain(last: Result, why: string, isResumed: boolean): Finished {
    const { api_error_status: status, terminal_reason } = last;
    if (terminal_reason === "api_error") {
      if (status === null || status === 408 || status === 429 || status >= 500) {
        return fail("model_unavailable", why);
      }
      // The API reads the whole transcript with the first request, and may not accept it.
      const isBadRequest = status === 400 && this.#apiError !== "billing_error";
      if (isResumed && isBadRequest && !this.#hasAnswer) return fail("resume_failed", why);
    }
    return fail("other", why);
  }
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const KINDS: Record<string, ActionKind> = {
  ...{ Read: "read", Edit: "edit", Write: "edit", Bash: "command", Grep: "search", Glob: "search" },
};

/** Without secrets, and without the word that the sandbox may have cut in half. */
function whole(value: string): string {
  const stream = new SecretStream();
  return stream.add(value) + stream.end({ isCutOff: value.length >= MAX_INPUT });
}

function describe(name: string, input: Record<string, unknown>) {
  const given = (key: string) => {
    const value = input[key];
    return typeof value === "string"
      ? whole(clean(value))
          .replace(/^\/workspace\//, "")
          .trim()
      : "";
  };
  const wordsFor: Record<string, [string, string]> = {
    Read: ["Read ", given("file_path")],
    Edit: ["Edit ", given("file_path")],
    Write: ["Write ", given("file_path")],
    Grep: ["Search for ", given("pattern")],
    Glob: ["Find files named ", given("pattern")],
    Bash: ["", given("command")],
  };
  const [does, what] = (Object.hasOwn(wordsFor, name) && wordsFor[name]) || ["", ""];
  const kind = (Object.hasOwn(KINDS, name) && KINDS[name]) || "other";
  const summary = cleanAndCut(what === "" ? name : does + what, MAX_SUMMARY) || "Use a tool";
  return { kind, summary };
}
