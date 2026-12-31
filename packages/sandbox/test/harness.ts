import type { SandboxSpec } from "@artisan/core";
import { anthropicKey, DockerSandboxProvider, EgressProxy } from "@artisan/sandbox";

// Run by docker-egress.test.ts, which kills it. Makes a sandbox and says which.

const spec = JSON.parse(process.argv[2] ?? "") as SandboxSpec;
const credentials = { model: anthropicKey("not-real-and-never-sent-anywhere") };
const provider = new DockerSandboxProvider(new EgressProxy({ credentials }));
console.log(JSON.stringify(await provider.create(spec)));
setInterval(() => undefined, 60_000);
