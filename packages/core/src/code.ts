import type { SandboxRef } from "./sandbox.ts";

/**
 * Moves a run's code in and out of sandboxes, so that commits outlive the sandbox they were made
 * in. The sandbox is untrusted: what comes out of it is only ever checked, never trusted.
 */
export interface CodeTransfer {
  /** Puts the repo in a sandbox at a commit, or at the tip of its default branch without one. */
  load(sandbox: SandboxRef, code: { repoId: string; commit?: string }): Promise<void>;
  /**
   * Keeps the agent's work outside the sandbox and returns its commit, or null when nothing has
   * changed since the code was loaded. A retry with the same key returns the same commit.
   */
  save(
    sandbox: SandboxRef,
    work: { idempotencyKey: string; repoId: string; branch: string },
  ): Promise<string | null>;
}
