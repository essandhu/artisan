import type { TokenCounts } from "@artisan/core";

/** Dollars per million tokens, which is the same as millionths of a dollar per token. */
interface Rates {
  input: number;
  output: number;
  /** Writing to the cache for five minutes, and for an hour. */
  write5m: number;
  write1h: number;
  read: number;
}

interface Price extends Rates {
  /** The rates for a request with a longer prompt than this. */
  long?: Rates & { above: number };
}

const rates = (input: number, output: number, read: number): Rates => ({
  ...{ input, output, read },
  write5m: input * 1.25,
  write1h: input * 2,
});

/**
 * The only models that can be asked, because the cost of any other is not known. Each takes up to a
 * million tokens. From https://platform.claude.com/docs/en/about-claude/pricing on 31 December 2026.
 */
const PRICES = new Map<string, Price>([
  ["claude-fable-5-2", rates(8, 40, 0.2)],
  ["claude-opus-5-6", rates(4, 20, 0.2)],
  ["claude-sonnet-5-6", rates(2, 10, 0.1)],
  [
    "claude-haiku-5-5",
    { ...rates(0.1, 0.5, 0.01), long: { above: 100_000, ...rates(0.5, 2.5, 0.05) } },
  ],
]);
const MAX_INPUT_TOKENS = 1_000_000;
/** The most that each of these models can write in one answer. */
const MAX_OUTPUT_TOKENS = 128_000;
/** Far more than a real request has. Reading millions would keep the harness busy for seconds. */
const MAX_VALUES = 200_000;
/** What running in one region costs more. The API's own settings can choose that too. */
const REGION_FACTOR = 1.1;

/** The API scales larger images down to 4,784 tokens. */
const IMAGE_TOKENS = 5000;
/** What the API adds of its own, such as how to use tools. It is under 1,000 for custom tools. */
const EXTRA_TOKENS = 5000;

/** Says why a request may not be sent. The sandbox is told. */
export class RefusedRequest extends Error {
  override readonly name = "RefusedRequest";
}

export interface PricedRequest {
  model: string;
  /** The most it could cost, before anything is known about it. Counting tokens is free. */
  maxMicroUsd: number;
  maxOutputTokens: number;
  /** Whether it asks to keep text for longer than five minutes, which costs more. */
  isKeptLong: boolean;
}

/**
 * The API says that its count of a prompt's tokens is an estimate, which can be off by a small
 * amount. So this much more is assumed.
 */
const COUNT_MARGIN = 1.05;

export interface CheckedRequest extends PricedRequest {
  /** What to send. Written anew, so that the API reads exactly what was checked here. */
  body: string;
  isStream: boolean;
}

type Fields = Record<string, unknown>;

/**
 * What a request may contain. Everything else is refused, so that something new in the API cannot
 * reach another address, read stored files or change the price before someone has looked at it.
 */
const REQUEST_FIELDS = new Set([
  ...["model", "max_tokens", "messages", "system", "stream", "stop_sequences", "metadata"],
  ...["temperature", "top_p", "top_k", "thinking", "output_config", "output_format"],
  ...["tools", "tool_choice", "cache_control", "context_management", "diagnostics"],
  ...["service_tier", "speed", "inference_geo"],
  // Only ever makes a request cheaper. The Agent SDK sends it after a refusal.
  "fallback_credit_token",
]);
/** What some of these may have in turn. */
const OPTION_FIELDS = new Map([
  ["metadata", new Set(["user_id"])],
  ["thinking", new Set(["type", "budget_tokens", "display", "block_binding"])],
  ["output_config", new Set(["effort", "format", "task_budget"])],
  ["output_format", new Set(["type", "schema"])],
  ["tool_choice", new Set(["type", "name", "disable_parallel_tool_use"])],
  ["context_management", new Set(["edits"])],
  ["diagnostics", new Set(["previous_message_id"])],
]);
const EDIT_FIELDS = new Map([
  ["clear_thinking_20251015", new Set(["type", "keep"])],
  [
    "clear_tool_uses_20250919",
    new Set(["type", "trigger", "keep", "clear_at_least", "exclude_tools", "clear_tool_inputs"]),
  ],
]);
const MESSAGE_FIELDS = new Set(["role", "content", "output_config", "clear_at"]);
const TOOL_FIELDS = new Set([
  ...["type", "name", "description", "input_schema", "input_examples", "strict", "cache_control"],
  ...["defer_loading", "eager_input_streaming", "allowed_callers"],
]);
const SOURCE_FIELDS = new Set(["type", "media_type", "data", "content"]);
/** The kinds of content, and what each may have. What is said to or by a tool can be anything. */
const BLOCK_FIELDS = new Map(
  Object.entries({
    text: ["text", "citations"],
    thinking: ["thinking", "signature"],
    redacted_thinking: ["data"],
    tool_use: ["id", "name", "input", "caller", "toolset_name"],
    tool_result: ["tool_use_id", "content", "is_error", "status", "toolset_name"],
    tool_reference: ["tool_name"],
    tool_addition: ["tool"],
    tool_removal: ["tool"],
    // `source` is only a label here. The API does not open it.
    search_result: ["source", "title", "content", "citations"],
    image: ["source", "transformations"],
    document: ["source", "title", "context", "citations"],
  }).map(([type, names]) => [type, new Set(["type", "cache_control", ...names])]),
);

/** Fails with `RefusedRequest` unless the request is safe to send and its price is known. */
export function checkRequest(content: Buffer, { isCount = false } = {}): CheckedRequest {
  const request = parse(content);
  try {
    return check(request, isCount);
  } catch (error) {
    // Thousands of lists inside each other use up the stack.
    if (error instanceof RangeError) throw new RefusedRequest("The request is nested too deeply");
    throw error;
  }
}

function check(request: Fields, isCount: boolean): CheckedRequest {
  allowOnly(request, REQUEST_FIELDS, "a request");
  for (const [name, names] of OPTION_FIELDS) {
    if (request[name] != null) allowOnly(request[name], names, `"${name}"`);
  }
  // Each of these may also be left out.
  if (!["standard", null, undefined].includes(request["speed"] as never)) refuse("fast mode");
  if (!["global", null, undefined].includes(request["inference_geo"] as never)) {
    refuse("a choice of region");
  }

  const model = request["model"];
  const price = typeof model === "string" ? PRICES.get(model) : undefined;
  if (typeof model !== "string" || !price) {
    throw new RefusedRequest(`The price of the model ${JSON.stringify(model)} is not known`);
  }

  for (const edit of list(fields(request["context_management"] ?? {})["edits"] ?? [])) {
    // One of the others asks the model for a summary, which costs extra.
    const type = kindOf(edit);
    const names = EDIT_FIELDS.get(type);
    if (!names) refuse(`context edits of the kind "${type}"`);
    allowOnly(edit, names, `context edits of the kind "${type}"`);
  }
  const found: Found = { images: 0, hasPdf: false, tools: new Map(), references: [] };
  for (const tool of list(request["tools"] ?? [])) checkTool(tool, found);
  checkContent(request["system"] ?? [], found);
  for (const message of list(request["messages"])) {
    allowOnly(message, MESSAGE_FIELDS, "a message");
    const effort = fields(message)["output_config"];
    if (effort != null) allowOnly(effort, new Set(["effort"]), "the output_config of a message");
    checkContent(fields(message)["content"] ?? [], found);
  }

  const maxOutputTokens = isCount ? 0 : request["max_tokens"];
  if (typeof maxOutputTokens !== "number" || !Number.isSafeInteger(maxOutputTokens)) {
    throw new RefusedRequest("max_tokens must be a whole number");
  }
  if (maxOutputTokens < 0 || maxOutputTokens > MAX_OUTPUT_TOKENS) {
    throw new RefusedRequest(`max_tokens must be from 0 to ${String(MAX_OUTPUT_TOKENS)}`);
  }

  const body = JSON.stringify(request);
  // No token is shorter than a byte. A PDF is compressed, so its size says nothing.
  let size = Buffer.byteLength(body) + found.images * IMAGE_TOKENS + EXTRA_TOKENS;
  // The API may write out the whole tool each time that it is named.
  const largest = Math.max(0, ...found.tools.values());
  for (const name of found.references) size += found.tools.get(name) ?? largest;
  const input = found.hasPdf ? MAX_INPUT_TOKENS : Math.min(size, MAX_INPUT_TOKENS);
  // In text, the quotes would have a backslash before them.
  const isKeptLong = /"ttl":(?!"5m"|null)/.test(body);
  const priced = { model, maxOutputTokens, isKeptLong };
  return {
    ...{ ...priced, body, isStream: request["stream"] === true },
    maxMicroUsd: isCount ? 0 : mostFor(priced, input),
  };
}

/** The most that a request can cost with a prompt of this many tokens. */
function mostFor(request: Omit<PricedRequest, "maxMicroUsd">, input: number): number {
  const { model, maxOutputTokens, isKeptLong } = request;
  const prompt = isKeptLong ? { write1h: input } : { write5m: input };
  return costOf(model, { ...NO_TOKENS, ...prompt, output: maxOutputTokens }, REGION_FACTOR);
}

/** The most that a request can cost whose prompt the API counted as no longer than this. */
export const mostForPrompt = (model: string, inputTokens: number, maxOutputTokens: number) =>
  mostFor({ model, maxOutputTokens, isKeptLong: false }, Math.ceil(inputTokens * COUNT_MARGIN));

/** The same request, with the most it can cost now that the API has counted its prompt. */
export const withCount = <R extends PricedRequest>(request: R, inputTokens: number): R => ({
  ...request,
  maxMicroUsd: Math.min(
    request.maxMicroUsd,
    mostFor(request, Math.ceil(inputTokens * COUNT_MARGIN)),
  ),
});

/**
 * What decides how long a prompt is. With `context_management`, the API counts what is left after it
 * has cleared old content. The API refuses the other options when it only counts.
 */
const COUNTED_FIELDS = [
  ...["model", "messages", "system", "tools", "tool_choice", "thinking", "cache_control"],
  ...["output_config", "output_format", "context_management"],
];

/** What to send to have the prompt of a checked request counted, which is free. */
export function toCount({ body }: Pick<CheckedRequest, "body">): string {
  const request = JSON.parse(body) as Fields;
  return JSON.stringify(
    Object.fromEntries(
      COUNTED_FIELDS.flatMap((name) => (name in request ? [[name, request[name]]] : [])),
    ),
  );
}

function refuse(what: string): never {
  throw new RefusedRequest(`The egress proxy does not allow ${what}`);
}

/**
 * Fails for JSON with too many values, whose number and not size makes it slow to read. This looks
 * only at the signs around them, and skips text.
 */
function requireFewValues(content: Buffer): void {
  const [quote, escape] = [0x22, 0x5c];
  let count = 0;
  let isText = false;
  for (let i = 0; i < content.length; i++) {
    const byte = content[i];
    if (isText) {
      if (byte === escape) i++;
      else if (byte === quote) isText = false;
    } else if (byte === quote) {
      isText = true;
      // A comma, or the start of a list or an object.
    } else if (byte === 0x2c || byte === 0x5b || byte === 0x7b) {
      if (++count > MAX_VALUES) throw new RefusedRequest("The request has too many values");
    }
  }
}

function parse(content: Buffer): Fields {
  requireFewValues(content);
  try {
    return fields(JSON.parse(content.toString("utf8")));
  } catch (error) {
    if (error instanceof RefusedRequest) throw error;
    throw new RefusedRequest("The request is not JSON");
  }
}

function fields(value: unknown): Fields {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Fields;
  throw new RefusedRequest("The request does not have the shape of a request to a model");
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  throw new RefusedRequest("The request does not have the shape of a request to a model");
}

/** An option that is null is not set. */
function allowOnly(value: unknown, names: ReadonlySet<string>, where: string): void {
  for (const [name, option] of Object.entries(fields(value))) {
    if (option !== null && !names.has(name)) refuse(`the option "${name}" in ${where}`);
  }
}

const kindOf = (value: unknown): string => String(fields(value)["type"]);

/** Allows only tools that run in the sandbox. The API's servers run some of the others. */
function checkTool(tool: unknown, { tools }: Found): void {
  const { type = null, name } = fields(tool);
  if (type !== null && type !== "custom") refuse(`the tool type ${JSON.stringify(type)}`);
  allowOnly(tool, TOOL_FIELDS, "a tool");
  if (typeof name !== "string") refuse("a tool without a name");
  const size = Buffer.byteLength(JSON.stringify(tool));
  tools.set(name, Math.max(size, tools.get(name) ?? 0));
}

/** What a request holds that costs more than its size says. */
interface Found {
  images: number;
  hasPdf: boolean;
  /** The size of each tool that it defines. */
  tools: Map<string, number>;
  /** The names of tools that it refers to, once for each time. */
  references: string[];
}

/** Goes through a message, and everything inside it. */
function checkContent(content: unknown, found: Found): void {
  if (typeof content === "string") return;
  for (const block of list(content)) {
    const type = kindOf(block);
    const names = BLOCK_FIELDS.get(type);
    if (!names) refuse(`content of the kind "${type}"`);
    allowOnly(block, names, `content of the kind "${type}"`);
    const { source, content: inner, tool } = fields(block);
    switch (type) {
      case "tool_reference":
        found.references.push(String(fields(block)["tool_name"]));
        break;
      case "tool_result":
      case "search_result":
        checkContent(inner ?? [], found);
        break;
      case "tool_addition":
      case "tool_removal":
        allowOnly(tool, new Set(["type", "name", "definition"]), `a "${type}"`);
        if (kindOf(tool) === "tool_definition") checkTool(fields(tool)["definition"], found);
        else if (kindOf(tool) !== "tool_reference") refuse("tools from another server");
        else found.references.push(String(fields(tool)["name"]));
        break;
      case "image":
        requireInside(source, ["base64"], type);
        found.images++;
        break;
      case "document": {
        const kind = requireInside(source, ["base64", "text", "content"], type);
        if (kind === "base64") found.hasPdf = true;
        if (kind === "content") checkContent(fields(source)["content"] ?? [], found);
        break;
      }
    }
  }
}

/** Fails for content that the API would have to fetch from an address or from stored files. */
function requireInside(source: unknown, allowed: string[], what: string): string {
  const kind = kindOf(source);
  if (!allowed.includes(kind)) refuse(`the content of this ${what} to be somewhere else`);
  allowOnly(source, SOURCE_FIELDS, `the source of this ${what}`);
  return kind;
}

interface BilledTokens {
  input: number;
  output: number;
  write5m: number;
  write1h: number;
  read: number;
}
const NO_TOKENS: BilledTokens = { input: 0, output: 0, write5m: 0, write1h: 0, read: 0 };

/** Rounded up, so that many small requests do not add up to too little. */
function costOf(model: string, tokens: BilledTokens, factor: number): number {
  const price = PRICES.get(model);
  if (!price) throw new Error(`The price of ${model} is not known`);
  const prompt = tokens.input + tokens.write5m + tokens.write1h + tokens.read;
  const by = price.long && prompt > price.long.above ? price.long : price;
  const cost =
    tokens.input * by.input +
    tokens.output * by.output +
    tokens.write5m * by.write5m +
    tokens.write1h * by.write1h +
    tokens.read * by.read;
  // Without the first step, 3 could become 4 because it was 3.0000000000000004.
  return Math.ceil(Number((cost * factor).toFixed(6)));
}

export interface Cost {
  microUsd: number;
  tokens?: TokenCounts;
}

/**
 * Finds out what a request really cost, from the answer as it passes by. What an answer that was cut
 * off had already cost is not known, but its first event says how much was read. So it counts as
 * that and all of the output it asked for.
 */
export class CostReader {
  readonly #request: PricedRequest;
  readonly #isStream: boolean;
  readonly #decoder = new TextDecoder();
  #text = "";
  #event = "";
  #usage: Fields = {};
  #hasStarted = false;
  #hasEnded = false;

  constructor(request: PricedRequest, contentType = "") {
    this.#request = request;
    this.#isStream = contentType.startsWith("text/event-stream");
  }

  add(piece: Uint8Array): void {
    this.#text += this.#decoder.decode(piece, { stream: true });
    if (!this.#isStream) return;
    const lines = this.#text.split(/\r\n|\n|\r(?!$)/);
    this.#text = lines.pop() ?? "";
    lines.forEach((line) => {
      this.#read(line);
    });
  }

  #read(line: string): void {
    if (line.startsWith("event:")) this.#event = line.slice(6).trim();
    if (!line.startsWith("data:")) return;
    if (this.#event === "message_stop") this.#hasEnded = this.#hasStarted;
    if (this.#event !== "message_start" && this.#event !== "message_delta") return;
    const data = tryParse(line.slice(5));
    const usage = this.#event === "message_start" ? tryFields(data?.["message"]) : data;
    this.#see(tryFields(usage?.["usage"]));
    if (this.#event === "message_start") this.#hasStarted = this.#usage["input_tokens"] != null;
  }

  /** Later counts are totals. They leave out what has not changed. */
  #see(usage: Fields = {}): void {
    for (const [name, value] of Object.entries(usage)) {
      if (value !== null) this.#usage[name] = value;
    }
  }

  /** Whether the answer has said how much was read, so that only the output is not known. */
  get hasStarted(): boolean {
    return this.#hasStarted;
  }

  /** Call it once the answer has ended. `isWhole` says whether it ended as it should. */
  cost(isWhole: boolean): Cost {
    if (!this.#isStream && isWhole) {
      this.#see(tryFields(tryParse(this.#text)?.["usage"]));
      this.#hasStarted = this.#hasEnded = true;
    }
    const { model, maxMicroUsd, maxOutputTokens } = this.#request;
    const billed = this.#hasStarted ? billedIn(this.#usage) : undefined;
    if (!billed) return { microUsd: maxMicroUsd };
    const factor = factorOf(this.#usage);
    if (!this.#hasEnded) {
      // Even if that is more than was expected, because the API says how much it read.
      return { microUsd: costOf(model, { ...billed, output: maxOutputTokens }, factor) };
    }
    return { microUsd: costOf(model, billed, factor), tokens: toCounts(billed) };
  }
}

const factorOf = (usage: Fields) =>
  ["global", "not_available", undefined].includes(usage["inference_geo"] as never)
    ? 1
    : REGION_FACTOR;

const toCounts = ({ input, output, read, write5m, write1h }: BilledTokens): TokenCounts => ({
  ...{ input, output, cacheRead: read, cacheWrite: write5m + write1h },
});

/** What the API may have done on its own servers for a lookup. Opening a page costs nothing extra. */
const LOOKUP_COUNTS = new Set(["web_search_requests", "web_fetch_requests"]);
/** $10 for 1,000, from the same page as the other prices. */
export const SEARCH_MICRO_USD = 10_000;

/** What a request that searched the web cost. Nothing if its usage has something unknown in it. */
export function costOfLookup(model: string, given: unknown): Cost | undefined {
  const usage = tryFields(given) ?? {};
  const billed = billedIn(usage, true);
  if (!billed) return undefined;
  const searches = Number(tryFields(usage["server_tool_use"])?.["web_search_requests"] ?? 0);
  const microUsd = costOf(model, billed, factorOf(usage)) + searches * SEARCH_MICRO_USD;
  return { microUsd, tokens: toCounts(billed) };
}

/** Nothing if any count is missing, or if the answer names a cost that is not known here. */
function billedIn(usage: Fields, isLookup = false): BilledTokens | undefined {
  const written = usage["cache_creation_input_tokens"] ?? 0;
  const write5m = tryFields(usage["cache_creation"])?.["ephemeral_5m_input_tokens"] ?? 0;
  const read = usage["cache_read_input_tokens"] ?? 0;
  const { input_tokens: input, output_tokens: output } = usage;
  if (![input, output, written, write5m, read].every(isCount)) return undefined;
  const more = Object.entries(tryFields(usage["server_tool_use"]) ?? {});
  const isKnown = ([name, count]: [string, unknown]) =>
    count === 0 || (isLookup && LOOKUP_COUNTS.has(name) && isCount(count));
  if (!more.every(isKnown) || (usage["speed"] ?? "standard") !== "standard") {
    return undefined;
  }
  // Only a model's own turn is in the counts above. Anything else would come on top.
  const turns = Array.isArray(usage["iterations"]) ? usage["iterations"] : [];
  if (turns.some((turn) => tryFields(turn)?.["type"] !== "message")) return undefined;
  const counts = { input, output, written, write5m, read } as Record<
    "input" | "output" | "written" | "write5m" | "read",
    number
  >;
  // What is not known to be for five minutes counts as an hour, which costs more.
  const short = Math.min(counts.write5m, counts.written);
  return {
    ...{ input: counts.input, output: counts.output, read: counts.read },
    ...{ write5m: short, write1h: counts.written - short },
  };
}

const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

function tryFields(value: unknown): Fields | undefined {
  return typeof value === "object" && value !== null ? (value as Fields) : undefined;
}

function tryParse(text: string): Fields | undefined {
  try {
    return tryFields(JSON.parse(text));
  } catch {
    return undefined;
  }
}
