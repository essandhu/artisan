import { generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TOKENS = {
  read: "ghs_read_notARealToken_0123456789",
  write: "ghs_write_notARealToken_012345",
  issues: "ghs_issues_notARealToken_01234",
};

interface Pull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  title: string;
  body: string;
  draft: boolean;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string };
}

/** Stands in for the parts of GitHub's API that Artisan uses, for the repo acme/app. */
export async function pretendGitHub(tipOf: (branch: string) => Promise<string | undefined>) {
  const state = {
    tokens: TOKENS,
    /** Every request, as `METHOD /path`. */
    asked: [] as string[],
    /** The body of each request for a token. */
    granted: [] as unknown[],
    pulls: [] as Pull[],
    /** In kilobytes, as GitHub says it. */
    size: 10,
    isInstalled: true,
    /** Whether the app was given the right to read issues. */
    mayReadIssues: true,
    /** Whether anyone can read the repo. */
    isPublic: false,
    /** What is at each path after the repo's own, for reading issues. */
    issues: new Map<string, unknown>(),
    /** What holds for main. */
    rules: [] as unknown[],
    tokenLastsMs: 3_600_000,
    /** Answers a request itself by returning true. */
    intercept: (() => false) as (
      asked: string,
      req: IncomingMessage,
      res: ServerResponse,
    ) => boolean | Promise<boolean>,
  };

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname, searchParams } = new URL(req.url ?? "", "http://localhost");
    const asked = `${req.method ?? ""} ${pathname}`;
    state.asked.push(asked);
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString() || "{}") as Record<string, unknown>;
    if (await state.intercept(asked, req, res)) return;
    const send = (status: number, content: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(content));

    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    if (asked === "GET /repos/acme/app/installation") {
      if (!isSigned(token)) return send(401, { message: "Bad JWT" });
      return state.isInstalled ? send(200, { id: 7 }) : send(404, { message: "Not Found" });
    }
    if (asked === "POST /app/installations/7/access_tokens") {
      if (!isSigned(token)) return send(401, { message: "Bad JWT" });
      state.granted.push(body);
      const { contents, issues } = body["permissions"] as Record<string, "read" | "write">;
      if (issues && !state.mayReadIssues) {
        return send(422, { message: "The permissions requested are not granted" });
      }
      const expires = new Date(Date.now() + state.tokenLastsMs).toISOString();
      return send(201, { token: state.tokens[contents ?? "issues"], expires_at: expires });
    }
    if (pathname.startsWith("/repos/acme/app/issues/")) {
      if (token !== state.tokens.issues && !state.isPublic) {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const found = state.issues.get(pathname.replace("/repos/acme/app", ""));
      return found === undefined ? send(404, { message: "Not Found" }) : send(200, found);
    }
    if (token !== state.tokens.read && token !== state.tokens.write)
      return send(401, { message: "Bad token" });
    if (asked === "GET /repos/acme/app") {
      return send(200, { size: state.size, default_branch: "main" });
    }
    if (asked === "GET /repos/acme/app/rules/branches/main") return send(200, state.rules);
    const ref = /^GET \/repos\/acme\/app\/git\/ref\/heads\/(.+)$/.exec(asked)?.[1];
    if (ref !== undefined) {
      const sha = await tipOf(ref);
      return sha === undefined
        ? send(404, { message: "Not Found" })
        : send(200, { object: { sha } });
    }
    if (asked === "GET /repos/acme/app/pulls") {
      const head = searchParams.get("head");
      const found = state.pulls.filter(({ head: { ref } }) => head === `acme:${ref}`);
      return send(200, found);
    }
    if (asked === "POST /repos/acme/app/pulls") {
      if (token !== state.tokens.write) return send(403, { message: "Resource not accessible" });
      const { title, body: text, head, base, draft } = body as Record<string, string>;
      if (state.pulls.some((pull) => pull.head.ref === head && pull.state === "open")) {
        const errors = [{ message: `A pull request already exists for acme:${String(head)}.` }];
        return send(422, { message: "Validation Failed", errors });
      }
      const pull = pullOf(state.pulls.length + 1, String(head), (await tipOf(String(head))) ?? "");
      Object.assign(pull, { title, body: text, draft, base: { ref: base } });
      state.pulls.push(pull);
      return send(201, pull);
    }
    return send(404, { message: "Not Found" });
  };

  const server = createServer((req, res) => void answer(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  return Object.assign(state, {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
}

export const pullOf = (number: number, ref: string, sha: string): Pull => ({
  ...{ number, html_url: `https://github.com/acme/app/pull/${String(number)}`, state: "open" },
  ...{ title: "", body: "", draft: false, merged_at: null, base: { ref: "main" } },
  head: { ref, sha, repo: { full_name: "acme/app" } },
});

function isSigned(jwt: string): boolean {
  const [head = "", claims = "", signature = ""] = jwt.split(".");
  const { iss, iat, exp } = JSON.parse(Buffer.from(claims, "base64url").toString() || "{}") as {
    iss?: string;
    iat?: number;
    exp?: number;
  };
  const now = Date.now() / 1000;
  return (
    iss === "Iv1.app" &&
    (iat ?? Infinity) < now &&
    (exp ?? 0) > now &&
    (exp ?? Infinity) <= now + 600 &&
    verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    )
  );
}
