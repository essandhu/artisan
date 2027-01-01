import {
  SandboxError,
  type AgentWork,
  type OutputChunk,
  type SandboxProvider,
} from "@artisan/core";
import { ClaudeAgentRunner } from "@artisan/runner";
import { expect, it } from "vitest";

it("leaves no part of a secret where it cuts what the program wrote before it failed", async () => {
  const key = `ghp_${"aB3dE5".repeat(6)}`;
  // The last 5,000 characters begin in the middle of the key.
  const errors = `It broke ${key} ${"x ".repeat(2485)}`;
  const chunks: OutputChunk[] = [0, 3000].map((at) => ({
    ...{ kind: "output", stream: "stderr", offset: at },
    data: new TextEncoder().encode(errors.slice(at, at + 3000)),
  }));
  chunks.push({ kind: "exit", reason: "exited", code: 1 });
  const sandboxes = {
    async *output() {
      yield* chunks;
      await Promise.resolve();
    },
    readFile: () => Promise.reject(new SandboxError("file_not_found", "There is none")),
  } as Partial<SandboxProvider> as SandboxProvider;
  const transcripts = { save: () => Promise.resolve(null), load: () => Promise.resolve(null) };
  const runner = new ClaudeAgentRunner({ sandboxes, transcripts });
  const id = JSON.stringify({ key: "run/a", sandbox: { provider: "fake", id: "s" }, exec: "e" });

  const events = [];
  for await (const event of runner.events({ runner: "claude", id }, 0)) events.push(event);
  expect(events).toMatchObject([{ type: "finished", outcome: "failed" }]);
  expect(JSON.stringify(events)).toContain("x x x");
  expect(JSON.stringify(events)).not.toMatch(/aB3|dE5/);
});

it("tells the agent when its work is done, after everything else that was asked", async () => {
  const jobs: string[] = [];
  const sandboxes = {
    writeFiles: (_, files) => {
      jobs.push(...files.map(({ content }) => new TextDecoder().decode(content)));
      return Promise.resolve();
    },
    exec: (sandbox, { idempotencyKey: id }) => Promise.resolve({ sandbox, id }),
  } as Partial<SandboxProvider> as SandboxProvider;
  const transcripts = { save: () => Promise.resolve(null), load: () => Promise.resolve(null) };
  const work: AgentWork = {
    ...{ idempotencyKey: "run/a", role: "implementer", model: "m", instructions: "Add an export." },
    acceptanceCriteria: [
      { id: "a1", text: "Quotes are escaped" },
      { id: "a2", text: "The order stays" },
    ],
    ...{ references: [], editablePaths: [], limits: { microUsd: 1, minutes: 1 } },
  };
  const runner = new ClaudeAgentRunner({ sandboxes, transcripts });
  await runner.start(work, { provider: "fake", id: "s" });
  await runner.start({ ...work, acceptanceCriteria: [] }, { provider: "fake", id: "s" });
  expect(jobs.map((job) => (JSON.parse(job) as { instructions: string }).instructions)).toEqual([
    "Add an export.\n\nThe work is done when all of this is true:\n- Quotes are escaped\n- The order stays",
    "Add an export.",
  ]);
});
