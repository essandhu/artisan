import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import type {
  AgentEvent,
  AgentRef,
  AgentRunner,
  AgentWork,
  BriefDraft,
  CodeTransfer,
  Integrator,
  NumberedMaterial,
  PreviewUrl,
  SandboxProvider,
  SandboxRef,
  SteerMessage,
  StopReason,
} from "@artisan/core";
import { FakeAgentRunner, type RecordedAttempt } from "@artisan/runner";
import { FakeSandboxProvider } from "@artisan/sandbox";

import { noIssues, plainDraft, PlainBriefWriter } from "./plain-brief-writer.ts";

/** Where the fake repo keeps its app, which is a single page. */
const PAGE = "index.html";
/** What the recorded agent says when it changes what the app looks like. */
const VISIBLE_EDIT = "Add the Download CSV button";

/** Loads itself again when it has changed, as a page from a development server does. */
const pageOf = (hasButton: boolean) => `<!doctype html>
<html lang="en">
<title>Orders</title>
<link rel="icon" href="data:,">
<style>
  body { margin: 0; padding: 28px; font: 15px/1.5 system-ui, sans-serif; color: #1d2430; }
  h1 { margin: 0 0 16px; font-size: 26px; }
  button { padding: 10px 14px; border: 0; border-radius: 6px; background: #1f5f4a; color: #fff; font: inherit; }
  table { width: 100%; margin-top: 16px; border-collapse: collapse; }
  :is(th, td) { padding: 11px 0; border-bottom: 1px solid #e4e7ec; text-align: left; }
</style>
<h1>Orders</h1>
${hasButton ? "<button>Download CSV</button>" : ""}
<table>
  <tr><th>Order<th>Customer<th>Date<th>Total
  <tr><td>1042<td>Harbor Books<td>Dec 28, 2026<td>$184.00
  <tr><td>1041<td>Nils, Berg &amp; Co<td>Dec 27, 2026<td>$96.50
  <tr><td>1040<td>Field Supply<td>Dec 27, 2026<td>$412.00
</table>
<script>
  const hasButton = document.querySelector("button") !== null;
  setInterval(async () => {
    const page = await fetch("/").then((response) => response.text(), () => null);
    // With a letter after it, because this script is in the page too.
    if (page?.startsWith("<!doctype") && /<button>[A-Z]/.test(page) !== hasButton) location.reload();
  }, 300);
</script>
`;
const writePage = (sandboxes: SandboxProvider, sandbox: SandboxRef, hasButton: boolean) =>
  sandboxes.writeFiles(sandbox, [
    { path: PAGE, content: new TextEncoder().encode(pageOf(hasButton)) },
  ]);

/** Its sandboxes are fake, but a preview shows the page in them for real. */
class PreviewableSandboxes extends FakeSandboxProvider {
  readonly #servers = new Map<string, Server>();

  override async preview(ref: SandboxRef, port: number): Promise<PreviewUrl> {
    const { expiresAt } = await super.preview(ref, port);
    let server = this.#servers.get(ref.id);
    if (!server) {
      server = createServer((_, res) => {
        this.readFile(ref, PAGE, 100_000).then(
          (page) => res.setHeader("content-type", "text/html; charset=utf-8").end(page),
          () => res.destroy(),
        );
      });
      this.#servers.set(ref.id, server);
      server.listen(0, "127.0.0.1").unref();
      await once(server, "listening");
    }
    const { port: ownPort } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${String(ownPort)}/`, expiresAt };
  }

  override lose(ref: SandboxRef): void {
    super.lose(ref);
    const server = this.#servers.get(ref.id);
    this.#servers.delete(ref.id);
    server?.closeAllConnections();
    server?.close();
  }
}

/**
 * Plays the same recorded attempt for every agent, so that any number of runs can start, and a run
 * that was paused has an agent to go on with.
 */
class RepeatingRunner implements AgentRunner {
  readonly #attempt: RecordedAttempt;
  readonly #sandboxes: SandboxProvider;
  readonly #sandboxOf = new Map<string, SandboxRef>();
  /** By idempotency key. Each plays one attempt. */
  readonly #runners = new Map<string, FakeAgentRunner>();
  readonly #runnerOf = new Map<string, FakeAgentRunner>();

  constructor(attempt: RecordedAttempt, sandboxes: SandboxProvider) {
    this.#attempt = attempt;
    this.#sandboxes = sandboxes;
  }

  async start(work: AgentWork, sandbox: SandboxRef): Promise<AgentRef> {
    const { idempotencyKey } = work;
    const runner =
      this.#runners.get(idempotencyKey) ??
      new FakeAgentRunner([this.#attempt], { speed: "normal" });
    this.#runners.set(idempotencyKey, runner);
    const ref = await runner.start(work);
    this.#runnerOf.set(ref.id, runner);
    this.#sandboxOf.set(ref.id, sandbox);
    return ref;
  }

  async find(idempotencyKey: string): Promise<AgentRef | null> {
    return (await this.#runners.get(idempotencyKey)?.find(idempotencyKey)) ?? null;
  }

  async *events(ref: AgentRef, afterSeq: number): AsyncGenerator<AgentEvent> {
    const sandbox = this.#sandboxOf.get(ref.id);
    for await (const event of this.#find(ref).events(ref, afterSeq)) {
      if (sandbox && event.type === "action_started" && event.summary.startsWith(VISIBLE_EDIT)) {
        await writePage(this.#sandboxes, sandbox, true);
      }
      yield event;
    }
  }

  async steer(ref: AgentRef, message: SteerMessage): Promise<void> {
    await this.#find(ref).steer(ref, message);
  }

  async stop(ref: AgentRef, reason: StopReason): Promise<void> {
    await this.#find(ref).stop(ref, reason);
  }

  #find(ref: AgentRef): FakeAgentRunner {
    const runner = this.#runnerOf.get(ref.id);
    if (!runner) throw new Error(`There is no agent ${ref.id}. It may be from before a restart.`);
    return runner;
  }
}

/** A plain brief with something in each list, so that there is something to try in the browser. */
function fakeDraft(sources: NumberedMaterial[]): BriefDraft {
  const own = (text: string) => ({ text, source: "", quote: "" });
  return {
    ...plainDraft(sources),
    criteria: [own("The checks of this repo pass.")],
    constraints: [own("Leave everything else as it is.")],
    questions: [own("Should this also work on a phone?")],
    references: sources
      .filter(({ content }) => content.type !== "text")
      .map(({ id, source }) => ({ ...own(`${source.label} shows what is meant.`), source: id })),
  };
}

/** Everything outside the control plane, in memory. `speed` 10 plays ten times as fast. */
export function fakeWorld(attempt: RecordedAttempt, speed: number) {
  const timeline = attempt.timeline.map(({ atMs, event }) => ({
    atMs: Math.round(atMs / speed),
    event,
  }));
  const sandboxes = new PreviewableSandboxes({
    programs: {
      pnpm: async (process) => {
        // The page is served from outside, so the fake repo's app only has to keep running.
        if (process.args[0] === "dev") {
          await once(process.signal, "abort");
          return 0;
        }
        await delay(5000 / speed, undefined, { signal: process.signal });
        process.stdout("All tests passed\n");
        return 0;
      },
    },
  });
  const loads = new Map<string, Promise<void>>();
  const code: CodeTransfer = {
    load: (sandbox, { idempotencyKey }) => {
      const load = loads.get(idempotencyKey) ?? writePage(sandboxes, sandbox, false);
      loads.set(idempotencyKey, load);
      return load;
    },
    save: (_, { idempotencyKey }) =>
      Promise.resolve({
        commit: createHash("sha1").update(idempotencyKey).digest("hex"),
        files: [{ path: PAGE, change: "modified" }],
      }),
  };
  let pullRequests = 0;
  // Nothing leaves this machine, so the link leads nowhere real.
  const integrator: Integrator = {
    push: () => delay(1000 / speed),
    async openPullRequest() {
      await delay(1000 / speed);
      const number = ++pullRequests;
      return { number, url: `https://example.com/pull/${String(number)}` };
    },
  };
  return {
    runner: new RepeatingRunner({ ...attempt, timeline }, sandboxes),
    code,
    integrator,
    sandboxes,
    briefWriter: new PlainBriefWriter(() => delay(1000 / speed), fakeDraft),
    issues: noIssues,
  };
}
