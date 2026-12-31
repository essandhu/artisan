import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

import { expect, it, vi } from "vitest";

import { runDocker } from "../src/docker-cli.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

it("is unavailable when no more files can be opened, which leaves a program without streams", async () => {
  const child = new EventEmitter();
  vi.mocked(spawn).mockReturnValue(child as never);
  setImmediate(() => child.emit("error", new Error("spawn docker EMFILE")));
  await expect(runDocker("version")).rejects.toMatchObject({ code: "unavailable" });
  // An error that nobody listens for would end the harness.
  expect(child.listenerCount("error")).toBeGreaterThan(0);
});
