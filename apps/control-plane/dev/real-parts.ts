import { GitCode, RunLookups, RunTranscripts, type GitCodeOptions } from "@artisan/control-plane";
import { modelLedger } from "@artisan/db";
import { ClaudeAgentRunner, RecordingRunner } from "@artisan/runner";
import {
  ClaudeWebReader,
  DockerSandboxProvider,
  EgressProxy,
  type Credential,
  type EgressProxyOptions,
} from "@artisan/sandbox";
import type { WebReader } from "@artisan/core";
import type { Pool } from "pg";

export interface RealPartsOptions {
  pool: Pool;
  credential: Credential;
  /** Tests put a server of their own in place of the internet. */
  outside?: EgressProxyOptions["outside"];
  /** Where the code comes from, and where copies of it are kept. */
  code: Omit<GitCodeOptions, "sandboxes" | "database">;
  image: string;
  /** Stands between the agents and the reader that looks things up for them. */
  guard?: (reader: WebReader) => WebReader;
}

/** Real agents in Docker sandboxes, which reach Claude only through the egress proxy. */
export function realParts(options: RealPartsOptions) {
  const { pool, credential, outside, code, image, guard } = options;
  const ledger = modelLedger(pool);
  const webReader = new ClaudeWebReader({ credential, ...(outside && { outside }) });
  const reader = guard ? guard(webReader) : webReader;
  const sandboxes = new DockerSandboxProvider(
    new EgressProxy({
      credentials: { model: credential },
      ledger,
      lookups: new RunLookups({ database: pool, ledger, reader }),
      ...(outside && { outside }),
    }),
  );
  return {
    sandboxes,
    code: new GitCode({ sandboxes, database: pool, ...code }),
    runner: new RecordingRunner(
      new ClaudeAgentRunner({ sandboxes, transcripts: new RunTranscripts(pool) }),
    ),
    sandbox: {
      source: { kind: "image" as const, name: image },
      resources: { cpus: 2, memoryGb: 4 },
    },
    agentNetwork: {
      allowedHosts: [],
      injectedCredentials: [{ name: "model", host: "api.anthropic.com" }],
      canLookUp: true,
    },
  };
}
