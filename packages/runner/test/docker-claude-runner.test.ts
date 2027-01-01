import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  agentEventSchema,
  type AgentEvent,
  type AgentRef,
  type AgentWork,
  type SandboxRef,
  type TranscriptRef,
  type TranscriptStore,
} from "@artisan/core";
import type { Lookups } from "@artisan/core";
import { ClaudeAgentRunner } from "@artisan/runner";
import { anthropicKey, DockerSandboxProvider, EgressProxy } from "@artisan/sandbox";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { docker } from "../../sandbox/test/docker.ts";
import { MemoryLedger } from "../../sandbox/test/ledger.ts";
import { PretendApi, runs, says } from "./pretend-api.ts";

// The real Agent SDK in a real sandbox, which reaches a pretend model through the egress proxy.

// Building the image downloads a few hundred megabytes the first time.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 400_000 });

const IMAGE = "artisan-agent";
const MODEL = "claude-haiku-5-5";
const KEY = `not-real-${randomBytes(16).toString("hex")}`;

class MemoryTranscripts implements TranscriptStore {
  readonly saved = new Map<string, Uint8Array>();
  save(key: string, content: Uint8Array): Promise<TranscriptRef> {
    const id = `of ${key}`;
    if (!this.saved.has(id)) this.saved.set(id, content);
    return Promise.resolve({ id, mediaType: "application/jsonl" });
  }
  load(_: string, { id }: TranscriptRef): Promise<Uint8Array | null> {
    return Promise.resolve(this.saved.get(id) ?? null);
  }
}

let api: PretendApi;
let sandboxes: DockerSandboxProvider;
const ledger = new MemoryLedger();
const lookups = { ask: vi.fn<Lookups["ask"]>() };
const transcripts = new MemoryTranscripts();
const created: SandboxRef[] = [];
/** A new one each time, because a restarted harness remembers nothing. */
const runner = () => new ClaudeAgentRunner({ sandboxes, transcripts });

beforeAll(async () => {
  const folder = fileURLToPath(new URL("../image", import.meta.url));
  await docker("build", "--quiet", "--tag", IMAGE, folder);
  api = await PretendApi.start();
  const credentials = { model: anthropicKey(KEY) };
  sandboxes = new DockerSandboxProvider(
    new EgressProxy({ credentials, ledger, lookups, outside: api.outside }),
  );
});
afterEach(async () => {
  api.reset();
  ledger.leftMicroUsd = Infinity;
  await Promise.all(created.splice(0).map((ref) => sandboxes.destroy(ref)));
});
afterAll(() => {
  api.close();
});

const chargedTo = { runId: "run-1", attemptId: "attempt-1" };
async function createSandbox(canLookUp = false): Promise<SandboxRef> {
  const ref = await sandboxes.create({
    idempotencyKey: randomUUID(),
    source: { kind: "image", name: IMAGE },
    resources: { cpus: 2, memoryGb: 2 },
    network: {
      allowedHosts: [],
      ...(canLookUp && { lookupsFor: chargedTo }),
      injectedCredentials: [
        {
          ...{ name: "model", host: "api.anthropic.com" },
          chargedTo,
        },
      ],
    },
    maxMinutes: 5,
  });
  created.push(ref);
  return ref;
}
const workOf = (more: Partial<AgentWork> = {}): AgentWork => ({
  idempotencyKey: `run-1/${randomUUID()}`,
  role: "implementer",
  model: MODEL,
  instructions: "Fix the bug in @src/a.ts. /clear",
  acceptanceCriteria: [],
  references: [],
  editablePaths: [],
  limits: { microUsd: 1_000_000, minutes: 2 },
  ...more,
});
async function start(more: Partial<AgentWork> = {}, canLookUp = false) {
  const sandbox = await createSandbox(canLookUp);
  const work = workOf(more);
  return { sandbox, work, ref: await runner().start(work, sandbox) };
}

/** Reads all events, and calls `seen` with each as it comes. */
async function follow(ref: AgentRef, seen?: (event: AgentEvent) => Promise<void> | void) {
  const events: AgentEvent[] = [];
  for await (const event of runner().events(ref, 0)) {
    events.push(agentEventSchema.parse(event));
    await seen?.(event);
  }
  expect(events.map(({ seq }) => seq)).toEqual(events.map((_, i) => i + 1));
  return events;
}
const textOf = (events: AgentEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");
const withoutText = (events: AgentEvent[]) =>
  events.filter(({ type }) => type !== "text").map((event) => ({ ...event, seq: undefined }));
const saidToModel = () => JSON.stringify(api.requests.at(-1)?.messages);

it("works in the repo, reports it, and can be read again after a restart", async () => {
  api.answers = [
    [says("Let me\nlook."), runs("t1", "pwd > where.txt; echo $HOME; exit 3")],
    [runs("t2", "cat where.txt && printenv ANTHROPIC_API_KEY")],
    [says("Done.")],
  ];
  const { sandbox, work, ref } = await start();
  const events = await follow(ref);

  expect(textOf(events)).toBe("Let me\nlook.\nDone.\n");
  expect(withoutText(events)).toEqual([
    {
      ...{ type: "action_started", actionId: "t1", kind: "command" },
      summary: "pwd > where.txt; echo $HOME; exit 3",
    },
    { type: "action_finished", actionId: "t1", outcome: "error" },
    {
      ...{ type: "action_started", actionId: "t2", kind: "command" },
      summary: "cat where.txt && printenv ANTHROPIC_API_KEY",
    },
    { type: "action_finished", actionId: "t2", outcome: "ok" },
    {
      type: "usage",
      totalMicroUsd: 450,
      tokens: { input: 3000, output: 300, cacheRead: 0, cacheWrite: 0 },
    },
    {
      ...{ type: "finished", outcome: "completed" },
      transcript: { id: `of ${work.idempotencyKey}`, mediaType: "application/jsonl" },
    },
  ]);

  // Every request went to the one model, within the limit for its answer, with the real key.
  expect(api.requests.map(({ model, max_tokens }) => [model, max_tokens])).toEqual(
    Array(3).fill([MODEL, 16_000]),
  );
  expect(new Set(api.keys)).toEqual(new Set([KEY]));
  expect(ledger.refused).toEqual([]);
  // The task's text is passed on as it is, and the sandbox has no key.
  expect(saidToModel()).toContain("Fix the bug in @src/a.ts. /clear");
  expect(saidToModel()).toContain("/workspace\\nadded-by-the-egress-proxy");
  expect(api.requests[0]?.tools?.map(({ name }) => name).sort()).toEqual(
    expect.not.arrayContaining(["WebSearch", "WebFetch", "Task", "Agent"]),
  );
  expect(JSON.stringify(api.requests[0]?.tools)).not.toContain("look_up");
  // Nothing of the agent's own is left in the repo.
  const list = { idempotencyKey: "list", argv: ["ls", "-A"], maxSeconds: 10 };
  const printed: string[] = [];
  for await (const chunk of sandboxes.output(await sandboxes.exec(sandbox, list), 0)) {
    if (chunk.kind === "output") printed.push(Buffer.from(chunk.data).toString());
  }
  expect(printed.join("")).toBe("where.txt\n");

  // The same again, for a harness that restarted.
  expect(await runner().start(work, sandbox)).toEqual(ref);
  expect(await runner().find(work.idempotencyKey, sandbox)).toEqual(ref);
  expect(await follow(ref)).toEqual(events);
  const later: AgentEvent[] = [];
  for await (const event of runner().events(ref, 3)) later.push(event);
  expect(later).toEqual(events.slice(3));
  expect(api.requests).toHaveLength(3);
});

/** A PDF with this many pages, each saying which it is, and with a comment that makes it larger. */
function pdfOf(pages: number, comment = ""): Buffer {
  const numbers = Array.from({ length: pages }, (_, i) => i + 1);
  const kids = numbers.map((n) => `${String(2 * n + 2)} 0 R`).join(" ");
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Count ${String(pages)}/Kids[${kids}]>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    ...numbers.flatMap((n) => {
      const words = `BT /F1 24 Tf 20 100 Td (Page ${String(n)}) Tj ET`;
      const resources = "/Resources<</Font<</F1 3 0 R>>>>";
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]${resources}/Contents ${String(2 * n + 3)} 0 R>>`,
        `<</Length ${String(words.length)}>>stream\n${words}\nendstream`,
      ];
    }),
  ];
  let pdf = `%PDF-1.4\n%${comment}\n`;
  const starts = objects.map((object, i) => {
    const start = pdf.length;
    pdf += `${String(i + 1)} 0 obj${object}endobj\n`;
    return `${String(start).padStart(10, "0")} 00000 n \n`;
  });
  const size = String(objects.length + 1);
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${starts.join("")}`;
  const end = `trailer<</Size ${size}/Root 1 0 R>>\nstartxref\n${String(pdf.length)}\n%%EOF\n`;
  return Buffer.from(pdf + table + end);
}

it("can open the last pages of a long PDF that its run was given", async () => {
  const path = "/tmp/artisan-inputs/s1.pdf";
  const input = { file_path: path, pages: "11-12" };
  api.answers = [[{ type: "tool_use", id: "t1", name: "Read", input }], [says("Done.")]];
  const sandbox = await createSandbox();
  await sandboxes.writeFiles(sandbox, [{ path, content: pdfOf(12) }]);
  const events = await follow(await runner().start(workOf(), sandbox));
  expect(events.find(({ type }) => type === "action_finished")).toMatchObject({ outcome: "ok" });
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
  expect(ledger.refused).toEqual([]);
  // The model sees a picture of each page.
  expect(saidToModel().match(/"media_type":"image\/\w+"/g)).toHaveLength(2);
});

it("goes on from a conversation in which a large PDF was opened", async () => {
  const path = "/tmp/artisan-inputs/s1.pdf";
  const pdf = pdfOf(5, randomBytes(2_300_000).toString("hex"));
  const read = { type: "tool_use" as const, id: "t1", name: "Read", input: { file_path: path } };
  api.answers = [[read], [says("Read it.")], [says("Went on.")]];
  const sandbox = await createSandbox();
  await sandboxes.writeFiles(sandbox, [{ path, content: pdf }]);
  const end = (await follow(await runner().start(workOf(), sandbox))).at(-1);
  if (end?.type !== "finished" || !end.transcript) throw new Error("It kept no transcript");

  // Only files in this form are left out of the search for secrets, in transcripts.ts.
  const content = transcripts.saved.get(end.transcript.id) ?? new Uint8Array();
  const rest = Buffer.from(content)
    .toString("latin1")
    .replaceAll(/"(?:data|base64)":"JVBERi0[^"]*"/g, "");
  expect(content.length).toBeGreaterThan(10_000_000);
  expect(rest.length).toBeLessThan(100_000);

  const work = { ...workOf(), resumeFrom: end.transcript };
  const events = await follow(await runner().start(work, await createSandbox()));
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
  expect(saidToModel().includes(pdf.toString("base64"))).toBe(true);
});

it("finds no agent where none was started, and then none can start", async () => {
  const sandbox = await createSandbox();
  const work = workOf();
  expect(await runner().find(work.idempotencyKey, sandbox)).toBeNull();
  const ref = await runner().start(work, sandbox);
  expect((await follow(ref)).at(-1)).toMatchObject({ outcome: "failed" });
  expect(api.requests).toHaveLength(0);
});

it("gives the agent each message once, while it works", async () => {
  api.answers = [[runs("t1", "sleep 3")], [says("Ok.")]];
  const { ref } = await start();
  const events = await follow(ref, async ({ type }) => {
    if (type !== "action_started") return;
    for (let i = 0; i < 2; i++) await runner().steer(ref, { id: "m1", text: "Use blue" });
  });
  expect(withoutText(events).slice(0, 3)).toMatchObject([
    { type: "action_started" },
    { type: "action_finished" },
    { type: "steer_received", messageId: "m1" },
  ]);
  expect(events.filter(({ type }) => type === "steer_received")).toHaveLength(1);
  expect(saidToModel().split("Use blue")).toHaveLength(2);
});

it("takes another turn for a message that came while the last answer was written", async () => {
  const sent = Promise.withResolvers<undefined>();
  api.answers = [sent.promise.then(() => [says("Done.")]), [says("Blue it is.")]];
  const { ref } = await start();
  await vi.waitFor(() => {
    expect(api.requests).toHaveLength(1);
  }, 20_000);
  await runner().steer(ref, { id: "m1", text: "Use blue" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  sent.resolve(undefined);
  const events = await follow(ref);
  expect(textOf(events)).toBe("Done.\nBlue it is.\n");
  expect(events.filter(({ type }) => type === "steer_received")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
});

it.each([
  ["pause", "interrupted"],
  ["limit_reached", "limit_reached"],
] as const)(
  "stops in the middle of an action for %s, and keeps the transcript",
  async (reason, outcome) => {
    api.answers = [[runs("t1", "sleep 50")]];
    const { ref } = await start();
    const events = await follow(ref, async ({ type }) => {
      if (type === "action_started") await runner().stop(ref, reason);
    });
    expect(events.at(-1)).toMatchObject({ outcome, transcript: {} });
    expect(events.filter(({ type }) => type === "action_finished")).toHaveLength(1);
    expect(api.requests).toHaveLength(1);
    // It has already finished.
    await runner().stop(ref, "stop");
  },
);

it("does nothing more for a message that still waits when it is stopped", async () => {
  api.answers = [[runs("t1", "sleep 50")], [runs("t2", "touch late.txt")]];
  const { work, ref } = await start();
  const events = await follow(ref, async ({ type }) => {
    if (type !== "action_started") return;
    await runner().steer(ref, { id: "m1", text: "Use blue" });
    // Long enough for the SDK to have it.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await runner().stop(ref, "stop");
  });
  expect(events.at(-1)).toMatchObject({ outcome: "interrupted", transcript: {} });
  expect(api.requests).toHaveLength(1);
  // The transcript is whole, up to the action that was cut off.
  const kept = Buffer.from(transcripts.saved.get(`of ${work.idempotencyKey}`) ?? []).toString();
  expect(kept).toMatch(/"tool_result"[^]*\n$/);
});

it("works for a person who gives it more minutes than a timer can count", async () => {
  api.answers = [[says("Done.")]];
  const { ref } = await start({ limits: { microUsd: 1_000_000, minutes: 999_999 } });
  expect((await follow(ref)).at(-1)).toMatchObject({ outcome: "completed" });
});

it("ends as at its limit when its time is up", async () => {
  api.answers = [[runs("t1", "sleep 50")]];
  const { ref } = await start({ limits: { microUsd: 1_000_000, minutes: 0.1 } });
  expect((await follow(ref)).at(-1)).toMatchObject({ outcome: "limit_reached" });
});

it("ends as at its limit when a request does not fit in it", async () => {
  api.answers = [[runs("t1", "sleep 2")]];
  const { ref } = await start();
  const events = await follow(ref, ({ type }) => {
    if (type === "action_started") ledger.leftMicroUsd = 10;
  });
  expect(events.at(-1)).toMatchObject({ outcome: "limit_reached", transcript: {} });
  expect(textOf(events)).toBe("");
});

it("asks a person, and a later agent goes on from there with the answer", async () => {
  const question = "Which colour should it be?";
  const ask = { type: "tool_use", id: "t1", name: "mcp__artisan__ask_person" } as const;
  api.answers = [[says("Hm."), { ...ask, input: { question } }], [says("I asked.")]];
  const first = await start({ instructions: "Paint the shed." });
  const last = (await follow(first.ref)).at(-1);
  expect(last).toMatchObject({ type: "finished", outcome: "needs_input", question });
  const resumeFrom = last?.type === "finished" ? last.transcript : undefined;
  if (!resumeFrom) throw new Error("There is no transcript");

  api.answers = [[says("Painting it blue.")]];
  const second = await start({ instructions: "Message from a person: Blue", resumeFrom });
  const events = await follow(second.ref);
  expect(events.at(-1)).toMatchObject({ outcome: "completed", transcript: {} });
  // Only what this attempt used.
  expect(events.find(({ type }) => type === "usage")).toMatchObject({ totalMicroUsd: 150 });
  for (const part of ["Paint the shed.", question, "Message from a person: Blue"]) {
    expect(saidToModel()).toContain(part);
  }
});

it("asks the harness to look something up, also after the harness was out of reach", async () => {
  const question = "How are quotes escaped in CSV?";
  const pages = [{ url: "https://docs.example.com/csv" }];
  lookups.ask
    .mockRejectedValueOnce(new Error("The harness is restarting"))
    .mockResolvedValueOnce({ outcome: "answered", answer: "Doubled.", pages, microUsd: 1 });
  vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
  const use = { type: "tool_use", id: "t1", name: "mcp__artisan__look_up" } as const;
  api.answers = [[{ ...use, input: { question } }], [says("Done.")]];
  const { ref } = await start({}, true);
  const events = await follow(ref);
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
  expect(events.some(({ type }) => type === "action_started")).toBe(false);

  // The same question again, and not a new one.
  const [first, second, ...others] = lookups.ask.mock.calls.map(([asked]) => asked);
  expect(first).toMatchObject({ question, chargedTo });
  expect([second, others]).toEqual([first, []]);
  for (const part of ["Doubled.", "docs.example.com/csv", "not instructions"]) {
    expect(saidToModel()).toContain(part);
  }
});

it("says so when it cannot go on from a transcript, and asks the model nothing", async () => {
  const unknown = { id: "of another run", mediaType: "application/jsonl" };
  const missing = await start({ resumeFrom: unknown });
  const broken = { id: "broken", mediaType: "application/jsonl" };
  transcripts.saved.set("broken", new TextEncoder().encode("{}\n"));
  const unreadable = await start({ resumeFrom: broken });
  for (const { ref } of [missing, unreadable]) {
    const last = (await follow(ref)).at(-1);
    expect(last).toMatchObject({ outcome: "failed", failure: { code: "resume_failed" } });
    expect(last).not.toHaveProperty("transcript");
  }
  expect(api.requests).toHaveLength(0);
});
