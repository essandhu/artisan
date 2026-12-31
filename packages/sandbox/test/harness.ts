import type { SandboxSpec } from "@artisan/core";
import { anthropicKey, DockerSandboxProvider, EgressProxy } from "@artisan/sandbox";

// Run by docker-egress.test.ts. Makes a sandbox and says which. Then it waits to be killed, or ends
// by itself if it was told not to wait.

const spec = JSON.parse(process.argv[2] ?? "") as SandboxSpec;
const credentials = { model: anthropicKey("not-real-and-never-sent-anywhere") };
const provider = new DockerSandboxProvider(new EgressProxy({ credentials }));
console.log(JSON.stringify(await provider.create(spec)));
if (process.argv[3] !== "no-wait") setInterval(() => undefined, 60_000);
