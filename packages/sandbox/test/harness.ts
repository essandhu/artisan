import type { SandboxSpec } from "@artisan/core";
import { anthropicKey, DockerSandboxProvider, EgressProxy } from "@artisan/sandbox";

import { MemoryLedger } from "./ledger.ts";

// Run by docker-egress.test.ts. Makes a sandbox and says which. Then it waits to be killed, or ends
// by itself if it was told not to wait. It can also be told to let the proxy fail to start at first.

const spec = JSON.parse(process.argv[2] ?? "") as SandboxSpec;
const credentials = { model: anthropicKey("not-real-and-never-sent-anywhere") };
const [, , , ...told] = process.argv;
const proxy = new EgressProxy({ credentials, ledger: new MemoryLedger() });
if (told.includes("fail-first")) {
  const serve = proxy.serve.bind(proxy);
  proxy.serve = () => {
    proxy.serve = serve;
    throw new Error("no space left on device");
  };
}
const provider = new DockerSandboxProvider(proxy);
console.log(JSON.stringify(await provider.create(spec)));
if (!told.includes("no-wait")) setInterval(() => undefined, 60_000);
