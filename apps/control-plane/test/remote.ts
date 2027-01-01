import type { ChildProcess } from "node:child_process";

import {
  IntegratorError,
  SandboxError,
  type AgentEvent,
  type AgentRunner,
  type BriefWriter,
  type CodeTransfer,
  type Drafting,
  type InputSource,
  type Integrator,
  type IntegratorErrorCode,
  type OutputChunk,
  type PreparedDraft,
  type SandboxErrorCode,
  type SandboxProvider,
} from "@artisan/core";

import type { World } from "./world.ts";

// Real sandboxes and agents live on when the server dies. To test that with fakes, the test keeps
// them and the server runs in a process of its own, calling them through these messages.

interface Call {
  id: number;
  name: string;
  args: unknown[];
}
interface Reply {
  id: number;
  value?: unknown;
  error?: { message: string; code?: SandboxErrorCode; refusal?: IntegratorErrorCode };
}

/** Answers a server's calls. `beforeReply` runs once a call has had its effect. */
export function serveWorld(
  server: ChildProcess,
  world: World,
  beforeReply: (name: string) => void = () => undefined,
): void {
  const streams = new Map<number, AsyncIterator<unknown>>();
  const sends = new Map<number, () => Promise<Drafting>>();
  const { sandboxes, code, integrator } = world;
  const open = (id: number, stream: AsyncIterable<unknown>) => {
    streams.set(id, stream[Symbol.asyncIterator]());
    return Promise.resolve(id);
  };
  /* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument --
     Both ends of these messages are in this file. */
  const answer = async ({
    id,
    name,
    args: [a, b, c],
  }: Call & { args: any[] }): Promise<unknown> => {
    switch (name) {
      case "create":
        return sandboxes.create(a);
      case "exec":
        return sandboxes.exec(a, b);
      case "destroy":
        return sandboxes.destroy(a);
      case "output":
        return open(id, sandboxes.output(a, b));
      case "load":
        return code.load(a, b);
      case "save":
        return code.save(a, b);
      case "prepare": {
        const prepared = await world.briefWriter.prepare(a);
        if (!prepared.isReady) return prepared;
        sends.set(id, () => prepared.send());
        return { isReady: true, maxMicroUsd: prepared.maxMicroUsd, id };
      }
      case "draft":
        return sends.get(a)?.() ?? Promise.reject(new Error("There is no such draft"));
      case "issue":
        return world.issues.load(a);
      case "push":
        return integrator.push(a);
      case "open":
        return integrator.openPullRequest(a);
      case "start":
        return world.start(a, b);
      case "find":
        return world.find(a);
      case "steer":
        return world.steer(a, b);
      case "stop":
        return world.stop(a, b);
      case "events":
        return open(id, world.events(a, b));
      case "next":
        return streams.get(a)?.next() ?? Promise.reject(new Error("There is no such stream"));
      default:
        return Promise.reject(new Error(`Unknown call ${name} ${String(c)}`));
    }
  };
  /* eslint-enable */

  server.on("message", (call: Call) => {
    void answer(call)
      .then(
        (value): Reply => ({ id: call.id, value }),
        (error: unknown): Reply => ({
          id: call.id,
          error: {
            message: String(error),
            ...(error instanceof SandboxError && { code: error.code }),
            ...(error instanceof IntegratorError && { refusal: error.code }),
          },
        }),
      )
      .then((reply) => {
        beforeReply(call.name);
        // The tests kill servers, so one may be gone before its answer reaches it.
        if (server.connected) server.send(reply, () => undefined);
      });
  });
}

/** The other end: a world that lives in the parent process. */
export function connectWorld(): {
  runner: AgentRunner;
  sandboxes: SandboxProvider;
  code: CodeTransfer;
  integrator: Integrator;
  briefWriter: BriefWriter;
  issues: InputSource<"github-issue">;
} {
  const waiting = new Map<number, (reply: Reply) => void>();
  let calls = 0;
  process.on("message", (reply: Reply) => {
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  const call = <T>(name: string, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = ++calls;
      waiting.set(id, ({ value, error }) => {
        if (!error) resolve(value as T);
        else if (error.code) reject(new SandboxError(error.code, error.message));
        else if (error.refusal) reject(new IntegratorError(error.refusal, error.message));
        else reject(new Error(error.message));
      });
      process.send?.({ id, name, args });
    });
  async function* stream<T>(name: string, ...args: unknown[]): AsyncGenerator<T> {
    const id = await call<number>(name, ...args);
    for (;;) {
      const item = await call<IteratorResult<T, undefined>>("next", id);
      if (item.done) return;
      yield item.value;
    }
  }
  const unused = () => Promise.reject(new Error("The control plane does not use this yet"));

  return {
    runner: {
      start: (work, sandbox) => call("start", work, sandbox),
      events: (ref, afterSeq) => stream<AgentEvent>("events", ref, afterSeq),
      find: (key) => call("find", key),
      steer: (ref, message) => call("steer", ref, message),
      stop: (ref, reason) => call("stop", ref, reason),
    },
    sandboxes: {
      create: (spec) => call("create", spec),
      exec: (ref, command) => call("exec", ref, command),
      output: (ref, afterByte) => stream<OutputChunk>("output", ref, afterByte),
      destroy: (ref) => call("destroy", ref),
      kill: unused,
      readFile: unused,
      writeFiles: unused,
      snapshot: unused,
      preview: unused,
    },
    code: {
      load: (sandbox, code) => call("load", sandbox, code),
      save: (sandbox, work) => call("save", sandbox, work),
    },
    integrator: {
      push: (work) => call("push", work),
      openPullRequest: (work) => call("open", work),
    },
    issues: { kind: "github-issue", load: (input) => call("issue", input) },
    briefWriter: {
      ...{ model: "fake-writer", maxMicroUsd: 200_000 },
      prepare: async (sources) => {
        const prepared = await call<PreparedDraft & { id: number }>("prepare", sources);
        if (!prepared.isReady) return prepared;
        return { ...prepared, send: () => call("draft", prepared.id) };
      },
    },
  };
}
