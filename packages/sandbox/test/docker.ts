import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { SnapshotRef } from "@artisan/core";

/** Small, and has the Node that the Docker provider needs inside a sandbox. */
export const TEST_IMAGE = "node:22-bookworm-slim";

/** Runs the Docker command line, and returns what it printed. */
export async function docker(...args: string[]): Promise<string> {
  return (await promisify(execFile)("docker", args)).stdout.trim();
}

/** The provider interface has no call for this, because snapshots are meant to be kept. */
export async function removeSnapshots(snapshots: SnapshotRef[]): Promise<void> {
  if (snapshots.length > 0) await docker("image", "rm", ...snapshots.map(({ id }) => id));
}
