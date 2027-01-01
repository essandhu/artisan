import { SandboxError, type OutputChunk, type SandboxProvider } from "@artisan/core";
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
