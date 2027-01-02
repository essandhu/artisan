import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { hasHeldSecretInLong } from "@artisan/core";

export interface KeySearch {
  /** False if the sandbox ended meanwhile, if it held too much, or if this was broken off. */
  isComplete: boolean;
  /** Where one of the harness's own keys is. */
  found: string[];
  megabytes: number;
}

/** Each prints `file-$MARK` or `MARK=$MARK` somewhere, which shows that the search finds things. */
const PLACES = {
  processes: "cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null",
  // The last three are not on the same disk as the rest.
  files: `echo "file-$MARK" >"/var/tmp/$MARK"
    { find / -xdev -type f ! -path '/proc/*' ! -path '/sys/*' -print0
      find /artisan /dev/shm /tmp -xdev -type f -print0; } 2>/dev/null | xargs -0r cat 2>/dev/null
    rm "/var/tmp/$MARK"`,
};
/** An agent could make a file that is as good as endless. A search without one takes under a minute. */
const MAX_SECONDS = 180;
const MAX_BYTES = 20_000_000_000;
const AT_ONCE = 4_000_000;
/** Longer than any key that the harness can hold, in any of its forms. */
const OVERLAP = 10_000;

/**
 * Looks for the keys that the harness holds in everything that a Docker sandbox has: its processes,
 * its files with those of its image, and what Docker knows of it. The content comes out to be
 * searched here, because a key must not go in, not even to look for it.
 */
export async function searchForKeys(
  sandboxId: string,
  signal?: AbortSignal,
  maxSeconds = MAX_SECONDS,
): Promise<KeySearch> {
  const search: KeySearch = { isComplete: true, found: [], megabytes: 0 };
  for (const [place, script] of Object.entries(PLACES)) {
    const { isComplete, isFound, bytes } = await searchOutput(
      sandboxId,
      script,
      maxSeconds,
      signal,
    );
    search.isComplete &&= isComplete;
    search.megabytes += bytes / 1_000_000;
    if (isFound) search.found.push(place);
  }
  const known = await promisify(execFile)("docker", ["inspect", sandboxId]).catch(() => null);
  if (!known) search.isComplete = false;
  else if (await hasHeldSecretInLong(known.stdout)) search.found.push("docker");
  search.megabytes = Math.round(search.megabytes);
  return search;
}

async function searchOutput(
  sandboxId: string,
  script: string,
  maxSeconds: number,
  signal?: AbortSignal,
) {
  const mark = randomUUID();
  // As root and with every right, which is more than any command of an agent has.
  const child = spawn(
    "docker",
    [
      ...["exec", "--privileged", "--user=0", `--env=MARK=${mark}`, sandboxId],
      // Ends it in there too, with everything that it started.
      ...[
        "timeout",
        "--signal=KILL",
        String(maxSeconds),
        "sh",
        "-c",
        `${script}\necho "end-$MARK"`,
      ],
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  // For one that hangs in there, and for when nobody waits any more.
  const limit = setTimeout(() => child.kill("SIGKILL"), (maxSeconds + 5) * 1000);
  const end = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", end);
  if (signal?.aborted) end();
  // How it ends does not matter, because only its last line says that it got to the end.
  child.on("error", () => undefined);
  const seen = { key: false, mark: false, end: false };
  let bytes = 0;
  let parts: Buffer[] = [];
  let size = 0;
  const look = async () => {
    // One character for each byte, so that nothing is lost in files that are not text.
    const text = Buffer.concat(parts).toString("latin1");
    seen.mark ||= text.includes(`file-${mark}`) || text.includes(`MARK=${mark}`);
    seen.end ||= text.includes(`end-${mark}`);
    if (await hasHeldSecretInLong(text)) seen.key = true;
    // A key may lie across two parts.
    parts = [Buffer.from(text.slice(-OVERLAP), "latin1")];
    size = 0;
  };
  for await (const part of child.stdout as AsyncIterable<Buffer>) {
    parts.push(part);
    size += part.length;
    bytes += part.length;
    if (size >= AT_ONCE) await look();
    if (bytes >= MAX_BYTES) end();
  }
  clearTimeout(limit);
  signal?.removeEventListener("abort", end);
  await look();
  return { isComplete: seen.mark && seen.end, isFound: seen.key, bytes };
}
