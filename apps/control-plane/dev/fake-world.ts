import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type {
  AgentEvent,
  AgentRef,
  AgentRunner,
  AgentWork,
  CodeTransfer,
  SteerMessage,
  StopReason,
} from "@artisan/core";
import { FakeAgentRunner, type RecordedAttempt } from "@artisan/runner";
import { FakeSandboxProvider } from "@artisan/sandbox";

/**
 * Plays the same recorded attempt for every agent, so that any number of runs can start, and a run
 * that was paused has an agent to go on with.
 */
class RepeatingRunner implements AgentRunner {
  readonly #attempt: RecordedAttempt;
  /** By idempotency key. Each plays one attempt. */
  readonly #runners = new Map<string, FakeAgentRunner>();
  readonly #runnerOf = new Map<string, FakeAgentRunner>();

  constructor(attempt: RecordedAttempt) {
    this.#attempt = attempt;
  }

  async start(work: AgentWork): Promise<AgentRef> {
    const { idempotencyKey } = work;
    const runner =
      this.#runners.get(idempotencyKey) ??
      new FakeAgentRunner([this.#attempt], { speed: "normal" });
    this.#runners.set(idempotencyKey, runner);
    const ref = await runner.start(work);
    this.#runnerOf.set(ref.id, runner);
    return ref;
  }

  async find(idempotencyKey: string): Promise<AgentRef | null> {
    return (await this.#runners.get(idempotencyKey)?.find(idempotencyKey)) ?? null;
  }

  async *events(ref: AgentRef, afterSeq: number): AsyncGenerator<AgentEvent> {
    yield* this.#find(ref).events(ref, afterSeq);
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

/** Everything outside the control plane, in memory. `speed` 10 plays ten times as fast. */
export function fakeWorld(attempt: RecordedAttempt, speed: number) {
  const timeline = attempt.timeline.map(({ atMs, event }) => ({
    atMs: Math.round(atMs / speed),
    event,
  }));
  const code: CodeTransfer = {
    load: () => Promise.resolve(),
    save: (_, { idempotencyKey }) =>
      Promise.resolve(createHash("sha1").update(idempotencyKey).digest("hex")),
  };
  return {
    runner: new RepeatingRunner({ ...attempt, timeline }),
    code,
    sandboxes: new FakeSandboxProvider({
      programs: {
        /** The fake repo's check. */
        pnpm: async (process) => {
          await delay(5000 / speed, undefined, { signal: process.signal });
          process.stdout("All tests passed\n");
          return 0;
        },
      },
    }),
  };
}
