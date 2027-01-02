import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { fileURLToPath } from "node:url";

import {
  CommandExitError,
  Sandbox,
  SandboxNotFoundError,
  Secret,
  Template,
  type SandboxNetworkOpts,
} from "e2b";

import { CPUS, MEMORY_GB, type TrialHost, type TrialNetwork, type TrialSandbox } from "./host.ts";
import { secondsSince } from "./notebook.ts";
import { required } from "./required.ts";

export const E2B_VARIABLES = ["E2B_API_KEY"];

const AGENT = "artisan-trial-agent";
const DOCKER = "artisan-trial-docker";
const PREFIX = "artisan-trial-";
const SIZE = { cpuCount: CPUS, memoryMB: MEMORY_GB * 1024 };
const IMAGE_FOLDER = fileURLToPath(new URL("../../../runner/image", import.meta.url));
/** A plain shell, as in the other sandboxes. E2B's own reads the user's settings first. */
const SHELL = ["/bin/sh", "-c"];

/**
 * Never leaves anything open that is not listed. E2B always opens a name server too, and lets
 * everything through to it, unless it is told that there is none.
 */
export function e2bNetwork(network: TrialNetwork, secret?: string): SandboxNetworkOpts {
  if (network === "open") return {};
  if (network.forward) throw new Error("E2B cannot forward requests to an HTTP address");
  const { allow, inject } = network;
  return {
    allowOut: [...allow, ...(inject ? [inject.host] : [])],
    denyOut: ["0.0.0.0/0"],
    dnsServers: [],
    allowPublicTraffic: false,
    ...(inject &&
      secret !== undefined && {
        rules: {
          [inject.host]: [{ transform: { headers: { [inject.header]: Secret.fill(secret) } } }],
        },
      }),
  };
}

export function openHost(): TrialHost {
  const account = { apiKey: required("E2B_API_KEY") };

  return {
    name: "E2B",
    // All of what a sandbox was given counts, whether it is used or not.
    price: ({ seconds }) => seconds * (CPUS * 0.000014 + MEMORY_GB * 0.0000045),
    snapshotKinds: ["files", "files and memory"],
    // It can use a SOCKS5 proxy of ours, but a codespace has no address for one.
    canForward: false,

    async prepare(say) {
      say("Having E2B build the agent's image. This takes a few minutes.");
      const agent = Template({ fileContextPath: IMAGE_FOLDER }).fromDockerfile(
        `${IMAGE_FOLDER}/Dockerfile`,
      );
      await Template.build(agent, AGENT, { ...account, ...SIZE });
      say("Having E2B build an image with Docker.");
      const docker = Template()
        .fromUbuntuImage("24.04")
        .aptInstall(["docker.io", "ca-certificates", "curl"]);
      await Template.build(docker, DOCKER, { ...account, ...SIZE });
    },

    async create({ from, network, seconds }) {
      const inject = network === "open" ? undefined : network.inject;
      let secret: string | undefined;
      if (inject) {
        secret = `${PREFIX}${randomBytes(8).toString("hex")}`;
        await Secret.create(secret, inject.value, account);
      }
      const template =
        typeof from === "object" ? from.snapshot : from === "docker" ? DOCKER : AGENT;
      const sandbox = await Sandbox.create(template, {
        ...account,
        timeoutMs: seconds * 1000,
        metadata: { trial: "artisan" },
        network: e2bNetwork(network, secret),
      });
      const trialSandbox = asTrialSandbox(sandbox, async () => {
        if (secret !== undefined) await Secret.destroy(secret, account);
      });
      if (network === "open") return trialSandbox;
      const start = performance.now();
      try {
        await writeHosts(trialSandbox, [...network.allow, ...(inject ? [inject.host] : [])]);
      } catch (error) {
        await trialSandbox.destroy();
        throw error;
      }
      return { ...trialSandbox, secondsForNames: secondsSince(start) };
    },

    async isRunning(id) {
      try {
        return (await Sandbox.getInfo(id, account)).state === "running";
      } catch (error) {
        if (error instanceof SandboxNotFoundError) return false;
        throw error;
      }
    },

    async start(id, script, onOutput) {
      const sandbox = await Sandbox.connect(id, account);
      const { pid } = await sandbox.commands.run(script, {
        ...{ background: true, timeoutMs: 0, shell: SHELL },
        ...{ onStdout: onOutput, onStderr: onOutput },
      });
      return String(pid);
    },

    async follow(id, commandId, onOutput) {
      const sandbox = await Sandbox.connect(id, account);
      const command = await sandbox.commands.connect(Number(commandId), {
        ...{ timeoutMs: 0, onStdout: onOutput, onStderr: onOutput },
      });
      return exitCode(command.wait());
    },

    async deleteSnapshot(id) {
      await Sandbox.deleteSnapshot(id, account);
    },

    async cleanUp() {
      let count = 0;
      const sandboxes = Sandbox.list({ ...account, query: { metadata: { trial: "artisan" } } });
      while (sandboxes.hasNext) {
        for (const { sandboxId } of await sandboxes.nextItems()) {
          await Sandbox.kill(sandboxId, account);
          count += 1;
        }
      }
      const secrets = Secret.list(account);
      while (secrets.hasNext) {
        for (const { name } of await secrets.nextItems()) {
          if (!name.startsWith(PREFIX)) continue;
          await Secret.destroy(name, account);
          count += 1;
        }
      }
      return count;
    },
  };
}

/** Without a name server, a program finds only the hosts that are written down. */
async function writeHosts(sandbox: TrialSandbox, hosts: string[]): Promise<void> {
  if (hosts.length === 0) return;
  const lines = await Promise.all(
    hosts.map(async (host) => `${(await lookup(host, { family: 4 })).address} ${host}`),
  );
  const { code, stderr } = await sandbox.run(
    `printf '%s\\n' '${lines.join("' '")}' >> /etc/hosts`,
    {
      root: true,
    },
  );
  if (code !== 0) throw new Error(`Could not write /etc/hosts: ${stderr}`);
}

function asTrialSandbox(sandbox: Sandbox, afterwards: () => Promise<void>): TrialSandbox {
  return {
    id: sandbox.sandboxId,
    async run(script, { root = false } = {}) {
      const options = { timeoutMs: 0, shell: SHELL, ...(root && { user: "root" }) };
      try {
        const { exitCode, stdout, stderr } = await sandbox.commands.run(script, options);
        return { code: exitCode, stdout, stderr };
      } catch (error) {
        if (!(error instanceof CommandExitError)) throw error;
        const { exitCode, stdout, stderr } = error as CommandExitError;
        return { code: exitCode, stdout, stderr };
      }
    },
    async write(path, content) {
      await sandbox.files.write(path, new Blob([Uint8Array.from(content)]));
    },
    snapshot: async (kind) =>
      (await sandbox.createSnapshot({ mode: kind === "files" ? "filesystem" : "full" })).snapshotId,
    async destroy() {
      await sandbox.kill();
      await afterwards();
      return {};
    },
  };
}

/** The library throws for every exit code but 0. */
async function exitCode(ended: Promise<{ exitCode: number }>): Promise<number> {
  try {
    return (await ended).exitCode;
  } catch (error) {
    if (error instanceof CommandExitError) return (error as CommandExitError).exitCode;
    throw error;
  }
}
