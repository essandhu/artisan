import { agentEventSchema } from "@artisan/core";
import { expect, it } from "vitest";

import { AgentReport } from "../src/claude/agent-report.ts";

/** Reads lines as the program in the sandbox prints them, and checks each event that they become. */
function read(...lines: unknown[]) {
  const report = new AgentReport();
  return lines
    .flatMap((line) => report.read(typeof line === "string" ? line : JSON.stringify(line)))
    .map((event, i) => {
      agentEventSchema.parse({ ...event, seq: i + 1 });
      return event;
    });
}
const delta = (text: string, type = "text") => ({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: `${type}_delta`, [type]: text } },
});
const says = (...content: unknown[]) => ({ type: "assistant", message: { content } });
const uses = (id: string, name: string, input: unknown) =>
  says({ type: "tool_use", id, name, input });
const answers = (id: string, is_error = false) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] },
});
const used = (costUSD: number) => ({
  "claude-haiku-5-5": {
    ...{ inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 },
    costUSD,
  },
});
const result = (more = {}) => ({
  ...{ type: "result", subtype: "success", is_error: false },
  ...more,
});
const end = (more = {}) => ({ type: "end", ...more });
/** How an agent ends whose last turn went like this. */
const outcome = (...lines: unknown[]) => read(...lines).at(-1);

it("passes on text as it comes, and ends each message with a new line before an action", () => {
  expect(
    read(
      ...[delta("Let me "), delta("look."), says({ type: "text", text: "Let me look." })],
      ...[uses("a", "Bash", { command: "ls" }), answers("a")],
      ...[delta("Done.\n"), says({ type: "text", text: "Done.\n" })],
    ),
  ).toEqual([
    { type: "text", text: "Let me " },
    { type: "text", text: "look." },
    { type: "text", text: "\n" },
    { type: "action_started", actionId: "a", kind: "command", summary: "ls" },
    { type: "action_finished", actionId: "a", outcome: "ok" },
    { type: "text", text: "Done.\n" },
  ]);
});

it("takes the whole message when none of it came in pieces", () => {
  expect(read(says({ type: "text", text: "Hi" }))).toEqual([
    { type: "text", text: "Hi" },
    { type: "text", text: "\n" },
  ]);
});

it("passes on the short updates that some models give as thinking", () => {
  const update = says({ type: "thinking", thinking: "Reading the tests." });
  expect(read(delta("Reading the tests.", "thinking"), update)).toEqual([
    { type: "text", text: "Reading the tests." },
    { type: "text", text: "\n" },
  ]);
  expect(read(says({ type: "thinking", thinking: "" }))).toEqual([]);
});

it("starts a new line when an answer that broke off begins again", () => {
  const begin = { type: "stream_event", event: { type: "message_start" } };
  expect(read(begin, delta("Half"), begin, delta("Whole"))).toEqual([
    { type: "text", text: "Half" },
    { type: "text", text: "\n" },
    { type: "text", text: "Whole" },
  ]);
});

it("says what each action does", () => {
  const actions: [string, unknown, string, string][] = [
    ["Read", { file_path: "/workspace/src/a.ts" }, "read", "Read src/a.ts"],
    ["Edit", { file_path: "/workspace/src/a.ts" }, "edit", "Edit src/a.ts"],
    ["Write", { file_path: "/etc/x" }, "edit", "Write /etc/x"],
    ["Grep", { pattern: "total" }, "search", "Search for total"],
    ["Glob", { pattern: "**/*.ts" }, "search", "Find files named **/*.ts"],
    ["Bash", { command: "pnpm test\nls" }, "command", "pnpm test\nls"],
    ["Bash", {}, "command", "Bash"],
    ["Other", null, "other", "Other"],
  ];
  for (const [name, input, kind, summary] of actions) {
    expect(read(uses("a", name, input))).toEqual([
      { type: "action_started", actionId: "a", kind, summary },
    ]);
  }
  const [long] = read(uses("a", "Bash", { command: `${"x".repeat(499)}😀` }));
  expect(long).toMatchObject({ summary: "x".repeat(499) });
});

it("reports the failure of an action, and ends those that are open when the agent ends", () => {
  const events = read(
    ...[uses("a", "Bash", { command: "x" }), uses("b", "Bash", { command: "y" })],
    ...[answers("a", true), end({ stopped: "stop" })],
  );
  expect(events.slice(2)).toEqual([
    { type: "action_finished", actionId: "a", outcome: "error" },
    { type: "action_finished", actionId: "b", outcome: "error" },
    { type: "finished", outcome: "interrupted" },
  ]);
});

it("adds up what each turn cost", () => {
  const events = read(
    result({ model_usage_since_last_result: used(0.01) }),
    result({ model_usage_since_last_result: used(0.0000015) }),
  );
  expect(events).toEqual([
    {
      type: "usage",
      totalMicroUsd: 10_000,
      tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
    },
    {
      type: "usage",
      totalMicroUsd: 10_002,
      tokens: { input: 20, output: 10, cacheRead: 6, cacheWrite: 4 },
    },
  ]);
});

it("ends with a question when the agent asked one, also if a message came after it", () => {
  const ask = (question: string) => uses("q", "mcp__artisan__ask_person", { question });
  expect(read(ask("Which colour?"), answers("q"), result(), end())).toEqual([
    { type: "finished", outcome: "needs_input", question: "Which colour?" },
  ]);
  expect(outcome(ask("One?"), ask("Two?"), result(), end())).toMatchObject({
    question: "One?\n\nTwo?",
  });
  const received = { type: "received", messageId: "m1" };
  expect(read(ask("Which colour?"), received, result(), end())).toEqual([
    { type: "steer_received", messageId: "m1" },
    // Nobody has seen the question before the agent ends, so the message cannot be the answer.
    { type: "finished", outcome: "needs_input", question: "Which colour?" },
  ]);
  expect(outcome(ask(""), result(), end())).toMatchObject({ outcome: "completed" });
});

it("leaves what is looked up to the harness, which records more about it", () => {
  const asked = uses("a", "mcp__artisan__look_up", { question: "Why?" });
  expect(read(asked, answers("a"))).toEqual([]);
});

const apiError = (api_error_status: number | null, text = "no") =>
  result({ is_error: true, terminal_reason: "api_error", api_error_status, result: text });
const refusal =
  "API Error: 400 This request could cost up to $0.03, and the attempt has $0.01 left";

it.each([
  ["nothing is wrong", [result(), end()], "completed", undefined],
  ["the limit has no room", [apiError(400, refusal), end()], "limit_reached", undefined],
  ["it was stopped", [result(), end({ stopped: "pause" })], "interrupted", undefined],
  ["its time is up", [end({ stopped: "limit_reached" })], "limit_reached", undefined],
  ["the API is busy", [apiError(529), end()], "failed", "model_unavailable"],
  ["the API is out of reach", [apiError(null), end()], "failed", "model_unavailable"],
  ["there are too many requests", [apiError(429), end()], "failed", "model_unavailable"],
  ["a request is wrong", [apiError(400), end()], "failed", "other"],
  ["the SDK fails", [end({ error: "It broke" })], "failed", "other"],
  ["it says nothing at all", [end()], "failed", "other"],
  ["there is no transcript to resume", [end({ resume: "missing" })], "failed", "resume_failed"],
  [
    "the SDK cannot find the transcript",
    [
      result({ is_error: true, startup_failure_reason: "resume_target_not_found" }),
      end({ resume: "tried" }),
    ],
    ...["failed", "resume_failed"],
  ],
  [
    "the API does not take the transcript",
    [apiError(400), end({ resume: "tried" })],
    ...["failed", "resume_failed"],
  ],
  [
    "there is no money, and not a bad transcript",
    [{ ...says(), error: "billing_error" }, apiError(400), end({ resume: "tried" })],
    ...["failed", "other"],
  ],
  [
    "a request is wrong after the transcript was taken",
    [says({ type: "text", text: "ok" }), apiError(400), end({ resume: "tried" })],
    ...["failed", "other"],
  ],
] as [string, unknown[], string, string | undefined][])(
  "says how it ended when %s",
  (_, lines, expected, code) => {
    const event = outcome(...lines);
    expect(event).toMatchObject({ type: "finished", outcome: expected });
    expect(event?.type === "finished" ? event.failure?.code : null).toBe(code);
  },
);

it("does not show the SDK's own error as something the agent said", () => {
  const error = { ...says({ type: "text", text: "API Error" }), error: "unknown" };
  expect(read(error)).toEqual([]);
});

it("explains an end that the program did not report", () => {
  const ended = (reason: "exited" | "killed" | "timed_out", errors = "") =>
    new AgentReport().exited(reason, errors).at(-1);
  expect(ended("timed_out")).toMatchObject({ outcome: "limit_reached" });
  expect(ended("killed")).toMatchObject({ outcome: "interrupted" });
  expect(ended("exited", "Cannot find module")).toMatchObject({
    failure: { code: "other", message: expect.stringContaining("Cannot find module") as string },
  });
});

it("makes valid events of whatever a sandbox prints", () => {
  const nonsense = [
    ...["", "not json", "null", "[]", "7", '{"type":"assistant"}', '{"type":"finished"}'],
    ...['{"type":"user","message":{"content":"x"}}', '{"type":"result"}', '{"type":"received"}'],
  ];
  const events = read(
    ...nonsense,
    ...[delta("a\0b\ud800"), delta("\0"), delta("y".repeat(45_000))],
    ...[uses("", "Bash", {}), uses("x".repeat(201), "Bash", {}), uses("a", "", {})],
    ...[uses("a", "Bash", { command: "again" }), answers("unknown"), answers("a"), answers("a")],
    result({ model_usage_since_last_result: { x: { costUSD: -1, inputTokens: "many" } } }),
  );
  expect(events.filter(({ type }) => type.startsWith("action"))).toHaveLength(2);
  const text = events.map((event) => (event.type === "text" ? event.text : "")).join("");
  expect(text).toBe(`ab\ufffd${"y".repeat(45_000)}\n`);
});

it("gives nothing after the end", () => {
  expect(read(result(), end(), delta("more"), end())).toHaveLength(1);
});

it("leaves no part of a secret where a text is cut short", () => {
  const key = `ghp_${"aB3dE5".repeat(6)}`;
  // Ends in the middle of the key. The program in the sandbox cuts an action's input at 1,000.
  const upTo = (length: number) => `${"x ".repeat(length)}${key} and more`.slice(length + 30);
  const long = "b".repeat(900);
  const texts = [
    read(uses("a", "Bash", { command: upTo(500) })),
    // What is removed before it brings the place where the sandbox cut it into view.
    read(
      uses("a", "Bash", {
        command: `PASSWORD=${long}1 echo ${"y ".repeat(35)}${key}`.slice(0, 1000),
      }),
    ),
    read(uses("q", "mcp__artisan__ask_person", { question: upTo(5000) }), result(), end()),
    read(end({ error: upTo(2000) })),
    new AgentReport().exited("exited", upTo(2000 - "The agent's program ended early. ".length)),
  ];
  for (const events of texts) {
    expect(events).not.toEqual([]);
    expect(JSON.stringify(events)).not.toMatch(/ghp_|aB3/);
  }
});
