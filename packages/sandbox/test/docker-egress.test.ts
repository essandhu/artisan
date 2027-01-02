import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import type { SandboxRef, SnapshotRef } from "@artisan/core";
import { anthropicKey, DockerSandboxProvider, EgressProxy } from "@artisan/sandbox";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { makeCertificate } from "./certificate.ts";
import { docker, removeSnapshots, TEST_IMAGE } from "./docker.ts";
import { MemoryLedger } from "./ledger.ts";

// What a real sandbox can reach, and what it can find out. The rules that the proxy decides by are
// tested in egress-proxy.test.ts.

// Making things ready may include downloading the image.
vi.setConfig({ testTimeout: 40_000, hookTimeout: 120_000 });

const KEY = `not-real-${randomBytes(16).toString("hex")}`;
const LISTED = "registry.example.com";
const LARGE = 20_000_000;
const NETWORK = {
  allowedHosts: [LISTED],
  injectedCredentials: [
    {
      ...{ name: "model", host: "api.anthropic.com" },
      chargedTo: { runId: "run-1", attemptId: "attempt-1" },
    },
  ],
};

/** Stands in for the internet, and remembers the key of each request. */
let outside: Server;
const keys: unknown[] = [];
const ledger = new MemoryLedger();
let cert: string;
let makeProxy: () => EgressProxy;
let provider: DockerSandboxProvider;
const created: SandboxRef[] = [];
const snapshots: SnapshotRef[] = [];

beforeAll(async () => {
  await docker("run", "--rm", "--entrypoint=true", TEST_IMAGE);
  const made = await makeCertificate([LISTED, "api.anthropic.com"]);
  cert = made.cert;
  outside = createServer(made, (request, response) => {
    keys.push(request.headers["x-api-key"]);
    request.resume();
    response.end(request.url === "/large" ? Buffer.alloc(LARGE) : `reached ${String(request.url)}`);
  });
  await once(outside.listen(0, "127.0.0.1"), "listening");
  const { port } = outside.address() as AddressInfo;
  const lookup: LookupFunction = (_host, { all }, callback) => {
    if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  makeProxy = () =>
    new EgressProxy({
      credentials: { model: anthropicKey(KEY) },
      ledger,
      outside: { lookup, port, ca: cert },
    });
  provider = new DockerSandboxProvider(makeProxy());
});
afterEach(async () => {
  keys.length = 0;
  ledger.requests.clear();
  await Promise.all(created.splice(0).map((ref) => provider.destroy(ref)));
});
afterAll(async () => {
  outside.closeAllConnections();
  outside.close();
  await removeSnapshots(snapshots);
});

const spec = (network = NETWORK) => ({
  idempotencyKey: randomUUID(),
  source: { kind: "image", name: TEST_IMAGE } as const,
  resources: { cpus: 1, memoryGb: 1 },
  network,
  maxMinutes: 5,
});
async function create(network = NETWORK) {
  const ref = await provider.create(spec(network));
  created.push(ref);
  return ref;
}
async function run(ref: SandboxRef, argv: string[], by = provider) {
  const env = { NODE_EXTRA_CA_CERTS: "/workspace/test.pem" };
  const command = { idempotencyKey: randomUUID(), argv, env, maxSeconds: 60 };
  const parts: Uint8Array[] = [];
  for await (const chunk of by.output(await by.exec(ref, command), 0)) {
    // On the other stream, Node warns when there is no certificate yet.
    if (chunk.kind === "output" && chunk.stream === "stdout") parts.push(chunk.data);
  }
  return Buffer.concat(parts).toString().trim();
}
/** Opens a connection through the proxy by hand, and prints how it answered. */
const CONNECT = `
  const open = (path) => new Promise((resolve, reject) => {
    http.request({ port: 3128, method: "CONNECT", path })
      .on("connect", (response, socket) => resolve({ status: response.statusCode, socket }))
      .on("error", reject).end();
  });
  const secured = async (servername) => {
    const { socket } = await open(servername + ":443");
    return tls.connect({ socket, servername, ALPNProtocols: ["http/1.1"] });
  };
  const print = (work) => work().then(console.log, (error) => console.log(error.code ?? error));`;
const node = (ref: SandboxRef, code: string, by?: DockerSandboxProvider) =>
  run(
    ref,
    ["node", "-e", `${CONNECT} print(async () => { ${code} }).then(() => process.exit())`],
    by,
  );
const giveCertificate = (ref: SandboxRef) =>
  provider.writeFiles(ref, [{ path: "test.pem", content: Buffer.from(cert) }]);
const ASK_MODEL = `
  const url = process.env.ANTHROPIC_BASE_URL + "/v1/messages";
  const headers = { "x-api-key": process.env.ANTHROPIC_API_KEY };
  const messages = [{ role: "user", content: "hi" }];
  const body = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, messages });
  const response = await fetch(url, { method: "POST", headers, body });
  return response.status + " " + await response.text();`;

it("reaches a listed host, and nothing else", async () => {
  const ref = await create();
  await giveCertificate(ref);
  const get = (path: string) => `
    const socket = await secured("${LISTED}");
    socket.write("GET ${path} HTTP/1.1\\r\\nHost: ${LISTED}\\r\\nConnection: close\\r\\n\\r\\n");
    const parts = [];
    for await (const part of socket) parts.push(part);
    const all = Buffer.concat(parts);
    const body = all.subarray(all.indexOf("\\r\\n\\r\\n") + 4);`;
  expect(await node(ref, `${get("/a")} return body.toString()`)).toBe("reached /a");
  expect(await node(ref, `${get("/large")} return body.length`)).toBe(String(LARGE));
  expect(await node(ref, 'return (await open("example.com:443")).status')).toBe("403");
  expect(await node(ref, 'return (await open("1.1.1.1:443")).status')).toBe("403");

  // Without asking the proxy there is no way at all, not even to this machine.
  const { Gateway } = JSON.parse(
    await docker("network", "inspect", "bridge", "--format", "{{json (index .IPAM.Config 0)}}"),
  ) as { Gateway: string };
  for (const host of ["1.1.1.1", Gateway]) {
    const direct = `await new Promise((resolve, reject) => {
      net.connect({ host: "${host}", port: 443, timeout: 3000 })
        .on("connect", resolve).on("error", reject).on("timeout", () => reject("timeout"));
    }); return "open"`;
    expect(await node(ref, direct)).toBe("ENETUNREACH");
  }
  expect(await node(ref, `return dns.promises.lookup("${LISTED}")`)).toMatch(/ENOTFOUND|EAI_AGAIN/);
});

it("reaches the model with a key that is nowhere in the sandbox", async () => {
  const ref = await create();
  expect(await node(ref, ASK_MODEL)).toBe("200 reached /v1/messages");
  expect(keys).toEqual([KEY]);
  // The sandbox reported nothing. The proxy knows all the same.
  const [measured] = [...ledger.requests.values()];
  expect(measured).toMatchObject({ chargedTo: { runId: "run-1", attemptId: "attempt-1" } });

  // As root and with every right, which is more than any command in the sandbox has.
  const search = async (secret: string) => {
    const script = `cat >/dev/shm/wanted
      { env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline; } 2>/dev/null |
        grep -aqFf /dev/shm/wanted && echo processes
      find / -xdev -type f ! -path '/proc/*' ! -path '/sys/*' ! -path /dev/shm/wanted -print0 |
        xargs -0 grep -alFf /dev/shm/wanted
      find /artisan /dev/shm /tmp -type f ! -name wanted -print0 | xargs -0r grep -alFf /dev/shm/wanted
      rm /dev/shm/wanted`;
    const args = ["exec", "--interactive", "--privileged", "--user=0", ref.id, "sh", "-c", script];
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "inherit"] });
    child.stdin.end(secret);
    return text(child.stdout);
  };
  // Shows that the search finds what is there, in each of the three places.
  const planted = randomUUID();
  const env = { PLANTED: planted };
  const command = { idempotencyKey: planted, argv: ["sleep", "60"], env, maxSeconds: 60 };
  await provider.exec(ref, command);
  await provider.writeFiles(ref, [{ path: "planted", content: Buffer.from(planted) }]);
  const found = await search(planted);
  expect(found).toContain("processes");
  expect(found).toContain("/workspace/planted");
  expect(await search(KEY)).toBe("");
  // Nor does Docker know it.
  expect(await docker("inspect", ref.id)).not.toContain(KEY);
  expect(await docker("top", ref.id, "-eo", "pid,args")).not.toContain(KEY);
});

it("cuts a sandbox off for good, also for what already runs in it", async () => {
  const ref = await create();
  const again = `for (;;) { try { await (async () => { ${ASK_MODEL} })(); } catch {} }`;
  const argv = ["node", "-e", `(async () => { ${again} })()`];
  const working = { idempotencyKey: randomUUID(), argv, maxSeconds: 60 };
  await provider.exec(ref, working);
  await expect.poll(() => keys.length, { timeout: 20_000 }).toBeGreaterThan(0);

  provider.cutOff(ref);
  await expect.poll(() => node(ref, ASK_MODEL), { timeout: 20_000 }).toContain("ECONNREFUSED");
  const sent = keys.length;
  // Another call would join it to the proxy again, if that were still allowed.
  expect(await run(ref, ["sh", "-c", "sleep 2; echo still here"])).toBe("still here");
  expect(keys.length).toBe(sent);
});

it("gives a sandbox only what its own spec lists, whatever its snapshot came from", async () => {
  const first = await create();
  const source = await provider.snapshot(first);
  snapshots.push(source);
  const [offline, noKey] = await Promise.all(
    [[], [LISTED]].map(async (allowedHosts) => {
      const network = { allowedHosts, injectedCredentials: [] };
      const ref = await provider.create({ ...spec(network), source });
      created.push(ref);
      return ref;
    }),
  );
  if (!offline || !noKey) throw new Error("Not created");
  expect(await node(offline, `return (await open("${LISTED}:443")).status`)).toBe("ECONNREFUSED");
  const ask =
    'return (await fetch("http://127.0.0.1:3128/model/v1/messages", { method: "POST" })).status';
  expect(await node(noKey, ask)).toBe("403");
  expect(await run(noKey, ["env"])).not.toContain("ANTHROPIC");
  expect(keys).toEqual([]);
});

it("does not let connections that are not read hold up the others", async () => {
  const ref = await create();
  await giveCertificate(ref);
  const code = `
    for (let i = 0; i < 20; i++) {
      const socket = await secured("${LISTED}");
      socket.write("GET /large HTTP/1.1\\r\\nHost: ${LISTED}\\r\\n\\r\\n");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    ${ASK_MODEL}`;
  expect(await node(ref, code)).toBe("200 reached /v1/messages");
});

it("keeps a connection open while others are broken off by the thousand", async () => {
  const ref = await create();
  await giveCertificate(ref);
  const code = `
    const kept = await secured("${LISTED}");
    for (let i = 0; i < 20; i++) {
      await Promise.all(Array.from({ length: 400 }, () => new Promise((resolve, reject) => {
        const socket = net.connect(3128, "127.0.0.1", () => socket.resetAndDestroy());
        socket.on("close", resolve).on("error", reject);
      })));
    }
    kept.write("GET /kept HTTP/1.1\\r\\nHost: ${LISTED}\\r\\nConnection: close\\r\\n\\r\\n");
    let all = "";
    for await (const part of kept) all += part;
    return all.split("\\r\\n\\r\\n")[1] + ", " + await (async () => { ${ASK_MODEL} })();`;
  expect(await node(ref, code)).toBe("reached /kept, 200 reached /v1/messages");
});

it("serves a sandbox after the proxy failed to start at first", async () => {
  const proxy = makeProxy();
  vi.spyOn(proxy, "serve").mockImplementationOnce(() => {
    throw new Error("no space left on device");
  });
  const other = new DockerSandboxProvider(proxy);
  const ref = await other.create(spec());
  created.push(ref);
  expect(await node(ref, ASK_MODEL, other)).toBe("200 reached /v1/messages");
});

it("gives up when the proxy never becomes ready, and can be asked again", async () => {
  const proxy = makeProxy();
  const other = new DockerSandboxProvider(proxy, { proxyStartMs: 3000 });
  const wanted = spec();
  vi.spyOn(proxy, "serve").mockImplementationOnce(() => () => undefined);
  await expect(other.create(wanted)).rejects.toMatchObject({ code: "unavailable" });
  const ref = await other.create(wanted);
  created.push(ref);
  expect(await node(ref, ASK_MODEL, other)).toBe("200 reached /v1/messages");
});

const HARNESS = fileURLToPath(new URL("./harness.ts", import.meta.url));

it.each([
  ["at once", []],
  ["after the proxy failed to start at first", ["fail-first"]],
])("waits for a sandbox, ready %s, but does not keep the harness running", async (_, more) => {
  const args = [HARNESS, JSON.stringify(spec()), "no-wait", ...more];
  const harness = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
  const [printed, ended] = await Promise.all([text(harness.stdout), once(harness, "exit")]);
  created.push(JSON.parse(printed) as SandboxRef);
  expect(ended).toEqual([0, null]);
});

it("serves a sandbox again after the harness was killed", async () => {
  const wanted = spec();
  const harness = spawn(process.execPath, [HARNESS, JSON.stringify(wanted)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const [line] = (await once(harness.stdout, "data")) as [Buffer];
    const ref = JSON.parse(line.toString()) as SandboxRef;
    created.push(ref);
    const servers = async () =>
      (await docker("top", ref.id, "-eo", "pid,args")).match(/serve-proxy 3128/g);
    expect(await servers()).toHaveLength(1);
    // While the first is still there, a second one leaves the sandbox to it.
    expect(await run(ref, ["echo", "ready"])).toBe("ready");
    await vi.waitFor(async () => {
      expect(await servers()).toHaveLength(1);
    }, 5000);

    harness.kill("SIGKILL");
    await vi.waitFor(async () => {
      expect(await node(ref, ASK_MODEL)).toBe("200 reached /v1/messages");
    }, 20_000);
    expect(keys).toEqual([KEY]);
  } finally {
    harness.kill("SIGKILL");
  }
});

it("does not take another program on its port for the proxy", async () => {
  const wanted = spec();
  const harness = spawn(process.execPath, [HARNESS, JSON.stringify(wanted)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const [line] = (await once(harness.stdout, "data")) as [Buffer];
    const ref = JSON.parse(line.toString()) as SandboxRef;
    created.push(ref);
    harness.kill("SIGKILL");
    await vi.waitFor(async () => {
      expect(await docker("top", ref.id, "-eo", "pid,args")).not.toContain("serve-proxy 3128");
    }, 10_000);
    const code =
      'http.createServer((_, response) => response.end("mine")).listen(3128, "127.0.0.1")';
    await docker("exec", "--detach", "--user=1000", ref.id, "node", "-e", code);
    await vi.waitFor(() => docker("exec", ref.id, "node", "-e", 'fetch("http://127.0.0.1:3128")'));

    const other = new DockerSandboxProvider(makeProxy(), { proxyStartMs: 3000 });
    await expect(run(ref, ["true"], other)).rejects.toThrow("held by another program");
    await docker("exec", "--user=1000", ref.id, "sh", "-c", "kill -9 -1").catch(() => undefined);
    expect(await node(ref, ASK_MODEL, other)).toBe("200 reached /v1/messages");
  } finally {
    harness.kill("SIGKILL");
  }
});
