import { createHash } from "node:crypto";

import {
  SandboxError,
  type AgentEvent,
  type AgentRef,
  type AgentRunner,
  type AgentWork,
  type BriefWriter,
  type BriefMaterial,
  type CodeTransfer,
  type Drafting,
  type InputSource,
  type Integrator,
  type NumberedMaterial,
  type PreparedDraft,
  type PushedWork,
  type SandboxRef,
  type SteerMessage,
  type StopReason,
} from "@artisan/core";
import { FakeAgentRunner, type PlaybackSpeed, type RecordedAttempt } from "@artisan/runner";
import { FakeSandboxProvider, type FakeProgram } from "@artisan/sandbox";

import { plainDraft } from "../dev/plain-brief-writer.ts";

type Event<E = AgentEvent> = E extends AgentEvent ? Omit<E, "seq"> : never;

const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
export const usage = (totalMicroUsd: number): Event => ({ type: "usage", totalMicroUsd, tokens });
export const finished = (outcome: "completed" | "limit_reached" = "completed"): Event => ({
  type: "finished",
  outcome,
});

/** An implementer that reports these events, each after its time in milliseconds. */
export const agent = (...events: (Event | [atMs: number, event: Event])[]): RecordedAttempt => {
  let atMs = 0;
  return {
    attemptId: "scripted",
    role: "implementer",
    timeline: events.map((item, i) => {
      const [at, event] = Array.isArray(item) ? item : [atMs, item];
      atMs = at;
      return { atMs, event: { ...event, seq: i + 1 } };
    }),
  };
};

/** Does some work, then keeps going until it is stopped. */
export const endless = () =>
  agent(
    { type: "action_started", actionId: "a", kind: "command", summary: "Work for hours" },
    usage(1000),
    [3_600_000, finished()],
  );

interface Script {
  attempts: RecordedAttempt[];
  speed?: PlaybackSpeed;
  /** What the repo's check command does. It passes by default. */
  check?: FakeProgram;
  /** Whether each attempt changes the code, in order. They all do by default. */
  changes?: boolean[];
  /** Whether the work of its first attempt can never be saved. */
  losesFirstSave?: boolean;
  /** Limits its agents obey in place of the ones they are given, as a misbehaving one might. */
  obeys?: AgentWork["limits"];
  /** Runs while code is loaded into each of its sandboxes. */
  whileLoading?: () => Promise<void>;
  /** How many times in a row its agents' events cannot be read. */
  brokenReads?: number;
  /** After this many events, the first connection to each of its agents is lost. */
  breaksAfter?: number;
  /** Whether every connection after that one stays silent. */
  isSilentAfterBreak?: boolean;
  /** After this many events, every connection to its agents is lost. */
  alwaysBreaksAfter?: number;
  /** After this many events, its agents' sandboxes are lost, and the agents with them. */
  losesSandboxAfter?: number;
  /** How many times in a row its agents cannot be looked up. */
  brokenFinds?: number;
  /** Whether every answer to starting its agents is lost, though they do start. */
  startsUnheard?: boolean;
  /** Whether the first message and the first stop sent to its agents fail to arrive. */
  failsFirstCalls?: boolean;
  /** Calls that never answer. */
  hangs?: ("steer" | "stop")[];
  /** Whether messages to its agents vanish, as if the agent never confirmed them. */
  losesMessages?: boolean;
  /** Runs before each push of its work. What it throws makes that push fail. */
  whilePushing?: () => unknown;
  /** Runs once its pull request is open, before the answer. What it throws loses the answer. */
  afterOpening?: () => unknown;
  /** Reported by each agent in place of its recording, exactly as written here. */
  reports?: AgentEvent[];
}

export interface DraftScript {
  /** Runs when the request is measured. What it returns is why none can be sent. */
  prepare?: () => Promise<Extract<PreparedDraft, { isReady: false }> | undefined>;
  /** Returns nothing for a plain brief. */
  send?: (sources: NumberedMaterial[]) => Promise<Drafting | undefined>;
  maxMicroUsd?: number;
}

/**
 * Everything outside the control plane, in memory. It gives each run its own recording and check,
 * so that many runs can share one server.
 */
export class World implements AgentRunner {
  readonly #scripts = new Map<string, Script>();
  readonly #runners = new Map<string, FakeAgentRunner>();
  readonly #deaf = new Set<string>();
  readonly #brokenReads = new Map<string, number>();
  readonly #breaksAfter = new Map<string, number>();
  /** Agents whose sandbox is lost. */
  readonly #lost = new Set<string>();
  readonly #failsOnce = new Set<string>();
  readonly #hangs = new Set<string>();
  readonly #reports = new Map<string, AgentEvent[]>();
  readonly #runnerOf = new Map<string, FakeAgentRunner>();
  readonly #scriptOf = new Map<string, Script>();
  /** Every distinct piece of work that an agent was started with. */
  readonly started = new Map<string, { work: AgentWork; sandbox: SandboxRef }>();
  ignoresStop = false;

  readonly sandboxes: FakeSandboxProvider = new FakeSandboxProvider({
    programs: {
      // `pnpm check <run>` is each test repo's check command.
      pnpm: (process) => this.#scripts.get(process.args[1] ?? "")?.check?.(process) ?? 0,
    },
  });

  readonly code: CodeTransfer = {
    load: async (sandbox, { repoId, commit }) => {
      // Each run in these tests has a repo of its own, with the same name.
      await this.#scripts.get(repoId)?.whileLoading?.();
      const content = new TextEncoder().encode(commit ?? "main");
      await this.sandboxes.writeFiles(sandbox, [{ path: "commit", content }]);
    },
    save: async (sandbox, { idempotencyKey }) => {
      await this.sandboxes.readFile(sandbox, "commit", 1000);
      const [runId = "", attempt = ""] = idempotencyKey.split("/");
      const index = Number(attempt.replace("attempt-", "")) - 1;
      if (index === 0 && this.#scripts.get(runId)?.losesFirstSave) {
        throw new Error("The code store is down");
      }
      if (this.#scripts.get(runId)?.changes?.[index] === false) return null;
      const commit = createHash("sha1").update(idempotencyKey).digest("hex");
      return { commit, files: [{ path: `${attempt}.txt`, change: "added" }] };
    },
  };

  /** Every push that arrived, and the pull requests that are open, by branch. */
  readonly pushes: PushedWork[] = [];
  readonly pullRequests = new Map<string, { number: number; title: string; body: string }>();

  readonly integrator: Integrator = {
    push: async (work) => {
      await this.#scripts.get(work.repoId)?.whilePushing?.();
      this.pushes.push(work);
    },
    openPullRequest: async ({ repoId, branch, title, body }) => {
      const number = this.pullRequests.get(branch)?.number ?? this.pullRequests.size + 1;
      this.pullRequests.set(branch, { number, title, body });
      await this.#scripts.get(repoId)?.afterOpening?.();
      return { number, url: `https://github.com/acme/${repoId}/pull/${String(number)}` };
    },
  };

  /** What is in each issue, by its number, and how often each was read. */
  readonly issuesAt = new Map<number, () => BriefMaterial[]>();
  readonly issueReads: string[] = [];
  readonly issues: InputSource<"github-issue"> = {
    kind: "github-issue",
    load: async ({ repo, number }) => {
      this.issueReads.push(`${repo}#${String(number)}`);
      return Promise.resolve(this.issuesAt.get(number)?.() ?? []);
    },
  };

  readonly #drafts = new Map<string, DraftScript>();
  /** The text of every source that a draft was asked for, and how often. */
  readonly drafted = new Map<string, number>();

  /** It makes a plain brief for nothing, unless `scriptDraft` says something else. */
  readonly briefWriter: BriefWriter = {
    model: "fake-writer",
    maxMicroUsd: 200_000,
    prepare: async (sources) => {
      const [first] = sources;
      const text = first?.content.type === "text" ? first.content.text : "";
      const { prepare, send, maxMicroUsd = 10_000 } = this.#drafts.get(text) ?? {};
      const refused = await prepare?.();
      if (refused) return refused;
      return {
        ...{ isReady: true, maxMicroUsd },
        send: async () => {
          this.drafted.set(text, (this.drafted.get(text) ?? 0) + 1);
          const ended = await send?.(sources);
          return ended ?? { outcome: "drafted", draft: plainDraft(sources), cost: { microUsd: 0 } };
        },
      };
    },
  };

  /** What happens when a brief is drafted from this text. */
  scriptDraft(text: string, script: DraftScript): void {
    this.#drafts.set(text, script);
  }

  script(runId: string, script: Script): void {
    this.#scripts.set(runId, script);
    const { attempts, speed = "full" } = script;
    this.#runners.set(runId, new FakeAgentRunner(attempts, { speed }));
  }

  /** The work given to each of a run's agents, in order. */
  workOf(runId: string): AgentWork[] {
    return [...this.started.values()]
      .map(({ work }) => work)
      .filter((work) => work.idempotencyKey.startsWith(`${runId}/`));
  }

  /** Where the newest agent of a run is working. */
  sandboxOf(runId: string): SandboxRef {
    const found = [...this.started.values()]
      .filter(({ work }) => work.idempotencyKey.startsWith(`${runId}/`))
      .at(-1);
    if (!found) throw new Error(`No agent has started for ${runId}`);
    return found.sandbox;
  }

  async start(work: AgentWork, sandbox: SandboxRef): Promise<AgentRef> {
    const runId = work.idempotencyKey.split("/")[0] ?? "";
    const script = this.#scripts.get(runId);
    const runner = this.#runners.get(runId);
    if (!runner) throw new Error(`There is no script for ${work.idempotencyKey}`);
    const ref = await runner.start({ ...work, limits: script?.obeys ?? work.limits });
    if (script?.losesMessages) this.#deaf.add(ref.id);
    if (script?.brokenReads) this.#brokenReads.set(ref.id, script.brokenReads);
    if (script?.breaksAfter) this.#breaksAfter.set(ref.id, script.breaksAfter);
    if (script?.failsFirstCalls) {
      this.#failsOnce.add(`steer ${ref.id}`).add(`stop ${ref.id}`);
    }
    for (const call of script?.hangs ?? []) this.#hangs.add(`${call} ${ref.id}`);
    if (script?.reports) this.#reports.set(ref.id, script.reports);
    this.started.set(work.idempotencyKey, { work, sandbox });
    this.#runnerOf.set(ref.id, runner);
    if (script) this.#scriptOf.set(ref.id, script);
    if (script?.startsUnheard) throw new Error("Timed out");
    return ref;
  }

  async find(idempotencyKey: string): Promise<AgentRef | null> {
    const runId = idempotencyKey.split("/")[0] ?? "";
    const script = this.#scripts.get(runId);
    if (script?.brokenFinds) {
      script.brokenFinds--;
      throw new Error("The connection was lost");
    }
    const runner = this.#runners.get(runId);
    const ref = (await runner?.find(idempotencyKey)) ?? null;
    if (ref) this.#checkLost(ref);
    return ref;
  }

  #checkLost(ref: AgentRef) {
    if (this.#lost.has(ref.id)) throw new SandboxError("lost", "The sandbox is gone");
  }

  async *events(ref: AgentRef, afterSeq: number): AsyncGenerator<AgentEvent> {
    this.#checkLost(ref);
    const script = this.#scriptOf.get(ref.id);
    const broken = this.#brokenReads.get(ref.id) ?? 0;
    if (broken > 0) {
      this.#brokenReads.set(ref.id, broken - 1);
      throw new Error("The connection was lost");
    }
    const reports = this.#reports.get(ref.id);
    if (reports) yield* reports.filter((event) => event.seq > afterSeq);
    else {
      const breaksAfter = this.#breaksAfter.get(ref.id);
      this.#breaksAfter.delete(ref.id);
      if (script?.isSilentAfterBreak && breaksAfter === undefined) {
        await new Promise(() => undefined);
      }
      for await (const event of this.#find(ref).events(ref, afterSeq)) {
        yield event;
        if (event.seq === script?.losesSandboxAfter) {
          this.#lost.add(ref.id);
          this.#checkLost(ref);
        }
        if (event.seq === (script?.alwaysBreaksAfter ?? breaksAfter))
          throw new Error("The connection was lost");
      }
    }
  }

  steer(ref: AgentRef, message: SteerMessage): Promise<void> {
    if (this.#hangs.has(`steer ${ref.id}`)) return new Promise(() => undefined);
    if (this.#failsOnce.delete(`steer ${ref.id}`)) return Promise.reject(new Error("Timed out"));
    return this.#deaf.has(ref.id) ? Promise.resolve() : this.#find(ref).steer(ref, message);
  }

  stop(ref: AgentRef, reason: StopReason): Promise<void> {
    if (this.#hangs.has(`stop ${ref.id}`)) return new Promise(() => undefined);
    if (this.#failsOnce.delete(`stop ${ref.id}`)) return Promise.reject(new Error("Timed out"));
    return this.ignoresStop ? Promise.resolve() : this.#find(ref).stop(ref, reason);
  }

  #find(ref: AgentRef): FakeAgentRunner {
    const runner = this.#runnerOf.get(ref.id);
    if (!runner) throw new Error(`There is no agent ${ref.id}`);
    return runner;
  }
}
