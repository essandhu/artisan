import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { removeSecrets } from "@artisan/core";
import { FakeSandboxProvider } from "@artisan/sandbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import type { Change } from "../src/code/changes.ts";
import { GitCode } from "../src/code/git-code.ts";
import { GitHubApp } from "../src/code/github-app.ts";
import { GitHubIntegrator } from "../src/code/github-integrator.ts";
import { pretendGitHub, pullOf } from "./github.ts";
import { createOrigin } from "./origin.ts";
import { SETUP } from "./setup.ts";

const database = useDatabase();
const BRANCH = "artisan/run-1";
const cleanUp: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const step of cleanUp.splice(0).reverse()) await step();
});

let origin: Awaited<ReturnType<typeof createOrigin>>;
let github: Awaited<ReturnType<typeof pretendGitHub>>;
/** What git asked the repo's own address for, and with which token. */
let gitAsked: { path: string; token: string }[];
/** Runs before git's requests are answered. */
let beforeGit: (req: IncomingMessage) => void;
/** Answers git with this status instead, if it returns one. */
let gitStatus: (token: string) => number | undefined;
let folder: string;
let sandboxes: FakeSandboxProvider;
let code: GitCode;
let app: GitHubApp;
let integrator: GitHubIntegrator;

const tipOf = async (branch: string) =>
  (await origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`)) || undefined;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "copies-"));
  origin = await createOrigin({ "README.md": "Hello\n", ".github/workflows/ci.yml": "on: push\n" });
  await origin.git("config", "http.receivepack", "true");
  gitAsked = [];
  beforeGit = () => undefined;
  gitStatus = () => undefined;
  const served = await origin.serve((req, res) => {
    const [, encoded = ""] = (req.headers.authorization ?? "").split(" ");
    const token = Buffer.from(encoded, "base64").toString().replace("x-access-token:", "");
    gitAsked.push({ path: req.url ?? "", token });
    beforeGit(req);
    const status = gitStatus(token);
    if (status !== undefined) res.writeHead(status).end();
    return status !== undefined;
  });
  github = await pretendGitHub(tipOf);
  app = new GitHubApp({ id: "Iv1.app", privateKey: github.privateKey, apiUrl: github.url });
  sandboxes = new FakeSandboxProvider({ programs: { node: () => 0 } });
  code = new GitCode({
    ...{ sandboxes, folder, database: database.pool, url: () => served.url },
    token: (repo) => app.token(repo, "read"),
    forgetToken: (repo) => {
      app.forgetToken(repo, "read");
    },
    size: (repo) => app.sizeOf(repo),
  });
  integrator = new GitHubIntegrator({
    ...{ app, code, database: database.pool, url: () => served.url, lookAgainMs: 1 },
  });
  cleanUp.push(
    () => rm(folder, { recursive: true, force: true }),
    origin.remove,
    served.close,
    github.close,
    () => {
      code.close();
    },
  );
});

const edit = (path: string, content: string): Change => ({
  ...{ path, mode: "100644", content: Buffer.from(content) },
});
/** Downloads the repo as a run does. */
const download = async () => {
  const sandbox = await sandboxes.create({
    ...SETUP.sandbox,
    ...{ network: { allowedHosts: [], injectedCredentials: [] }, maxMinutes: 5 },
    idempotencyKey: "one",
  });
  await code.load(sandbox, { idempotencyKey: "load", repoId: "repo-1" });
};
/** Saves changes on top of a commit, as the work of one attempt. */
const work = (base: string, ...changes: Change[]) =>
  code.useCopy("repo-1", async (copy) => {
    const about = { message: "Changes", author: "Artisan <artisan@artisan.invalid>" };
    const commit = await copy.commit(base, changes, about);
    return copy.nameOnce(`refs/artisan/saved/${commit}`, commit);
  });
const pushed = (commit: string, firstCommit = commit, branch = BRANCH) => ({
  ...{ idempotencyKey: `run-1/${commit}`, repoId: "repo-1", branch, commit, firstCommit },
});
const words = { title: "Add CSV export", body: "It passed." };
const pushRequests = () => gitAsked.filter(({ path }) => path.endsWith("/git-receive-pack"));

describe("a push", () => {
  let commit: string;
  beforeEach(async () => {
    await download();
    commit = await work(origin.first, edit("README.md", "Hello there\n"));
  });

  it("adds the work to the run's own branch, and leaves main as it was", async () => {
    await integrator.push(pushed(commit));
    expect(await tipOf(BRANCH)).toBe(commit);
    expect(await tipOf("main")).toBe(origin.first);
    const next = await work(commit, edit("a.txt", "a\n"));
    await integrator.push(pushed(next, commit));
    expect(await tipOf(BRANCH)).toBe(next);
  });

  it("does nothing the second time, also when the first answer was lost", async () => {
    const work = pushed(commit);
    await Promise.all([integrator.push(work), integrator.push(work)]);
    await integrator.push(work);
    expect(pushRequests()).toHaveLength(1);
  });

  it.each(["main", "MAIN", "feature", "artisan/", "artisan/../main", "artisan/x:main"])(
    "to %s is refused before GitHub is contacted",
    async (branch) => {
      const before = [gitAsked.length, github.asked.length];
      const push = integrator.push(pushed(commit, commit, branch));
      await expect(push).rejects.toMatchObject({ code: "refused" });
      const open = integrator.openPullRequest({ ...pushed(commit, commit, branch), ...words });
      await expect(open).rejects.toMatchObject({ code: "refused" });
      expect([gitAsked.length, github.asked.length]).toEqual(before);
      expect(await tipOf("main")).toBe(origin.first);
    },
  );

  it("is refused to the default branch, even if that looks like a run's", async () => {
    await database.pool.query(
      `insert into repo (id, owner, name, default_branch, check_command)
       values ('odd', 'acme', 'odd', $1, 'pnpm check')`,
      [BRANCH],
    );
    const push = integrator.push({ ...pushed(commit), repoId: "odd" });
    await expect(push).rejects.toMatchObject({ code: "refused" });
  });

  it("never overwrites what someone else put on the branch", async () => {
    await integrator.push(pushed(commit));
    const other = await origin.git("commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Mine");
    await origin.git("update-ref", `refs/heads/${BRANCH}`, other);
    const next = await work(commit, edit("a.txt", "a\n"));
    const push = integrator.push(pushed(next, commit));
    await expect(push).rejects.toMatchObject({
      ...{ code: "refused", message: expect.stringContaining("someone else") as string },
    });
    expect(await tipOf(BRANCH)).toBe(other);
  });

  it("loses to someone who changes the branch at the same moment", async () => {
    const other = await origin.git("commit-tree", `${origin.first}^{tree}`, "-m", "Mine");
    beforeGit = ({ url }) => {
      // Git has been told what is on the branch by now, and sends the work.
      if (!url?.endsWith("/git-receive-pack")) return;
      const cwd = fileURLToPath(origin.url);
      execFileSync("git", ["update-ref", `refs/heads/${BRANCH}`, other], { cwd });
    };
    await expect(integrator.push(pushed(commit))).rejects.toMatchObject({ code: "refused" });
    expect(await tipOf(BRANCH)).toBe(other);
  });

  it("is refused if the work changes a GitHub Actions file, and says which", async () => {
    for (const change of [
      edit(".github/workflows/ci.yml", "on: pull_request\n"),
      edit(".github/workflows/new.yml", "on: push\n"),
      { path: ".github/workflows/ci.yml", mode: null } as const,
      edit(".github/actions/setup/index.js", "steal()\n"),
      edit("action.yml", "runs:\n"),
      edit("tools/setup/action.yaml", "runs:\n"),
    ]) {
      const first = await work(commit, change);
      const last = await work(first, edit("a.txt", "a\n"));
      const push = integrator.push(pushed(last, commit));
      await expect(push).rejects.toMatchObject({
        ...{ code: "refused", message: expect.stringContaining(change.path) as string },
      });
    }
    expect(await tipOf(BRANCH)).toBeUndefined();
  });

  it("sees an edit of a GitHub Actions file that a later commit undid", async () => {
    const first = await work(commit, edit(".github/workflows/ci.yml", "on: pull_request\n"));
    const last = await work(first, edit(".github/workflows/ci.yml", "on: push\n"));
    await expect(integrator.push(pushed(last, commit))).rejects.toMatchObject({ code: "refused" });
  });

  it("does not happen when the run's changes cancel out", async () => {
    const undone = await work(commit, edit("README.md", "Hello\n"));
    await expect(integrator.push(pushed(undone, commit))).rejects.toMatchObject({
      code: "no_changes",
    });
    expect(await tipOf(BRANCH)).toBeUndefined();
  });

  it("gets a new token after git was refused, as when the app was installed again", async () => {
    const isOld = new Set([github.tokens.write]);
    gitStatus = (token) => (isOld.has(token) ? 401 : undefined);
    await expect(integrator.push(pushed(commit))).rejects.toThrow();
    github.tokens = { ...github.tokens, write: "ghs_second_notARealToken_0123456" };
    await integrator.push(pushed(commit));
    expect(await tipOf(BRANCH)).toBe(commit);
  });

  it.each([500, 503, 429])("counts %i from git as GitHub being unavailable", async (status) => {
    gitStatus = () => status;
    await expect(integrator.push(pushed(commit))).rejects.toMatchObject({ code: "unavailable" });
  });

  it("counts a refused connection as GitHub being unavailable", async () => {
    const url = () => "http://127.0.0.1:1/app.git";
    const away = new GitHubIntegrator({ app, code, database: database.pool, url });
    await expect(away.push(pushed(commit))).rejects.toMatchObject({ code: "unavailable" });
  });

  // Windows cannot run the script that stands in for git here.
  it.skipIf(process.platform === "win32")("never shows its token in a command", async () => {
    const programs = await mkdtemp(join(tmpdir(), "programs-"));
    cleanUp.push(() => rm(programs, { recursive: true }));
    const log = join(programs, "log");
    const path = process.env["PATH"] ?? "";
    await writeFile(
      join(programs, "git"),
      `#!/bin/sh\necho "$@" >> '${log}'\nPATH='${path}' exec git "$@"\n`,
    );
    await chmod(join(programs, "git"), 0o755);
    vi.stubEnv("PATH", `${programs}${delimiter}${path}`);
    await integrator.push(pushed(commit));
    const commands = await readFile(log, "utf8");
    expect(commands).toMatch(/ls-remote[^]* push /);
    expect(commands).not.toContain(github.tokens.write);
    const encoded = Buffer.from(`x-access-token:${github.tokens.write}`).toString("base64");
    expect(commands).not.toContain(encoded);
  });

  it("is refused for good when GitHub's own rules say no", async () => {
    const hook = join(fileURLToPath(origin.url), ".git/hooks/pre-receive");
    await writeFile(
      hook,
      "#!/bin/sh\necho 'GH013: Repository rule violations found' >&2\nexit 1\n",
    );
    await chmod(hook, 0o755);
    await expect(integrator.push(pushed(commit))).rejects.toMatchObject({
      ...{ code: "refused", message: expect.stringContaining("GH013") as string },
    });
  });

  it("uses a token that can write, and the download one that cannot", async () => {
    await integrator.push(pushed(commit));
    const uses = (part: string) =>
      new Set(gitAsked.filter(({ path }) => path.includes(part)).map(({ token }) => token));
    expect([...uses("receive-pack")]).toEqual([github.tokens.write]);
    expect(gitAsked[0]?.token).toBe(github.tokens.read);
    expect(github.granted).toEqual([
      { repositories: ["app"], permissions: { contents: "read", metadata: "read" } },
      {
        repositories: ["app"],
        permissions: { contents: "write", metadata: "read", pull_requests: "write" },
      },
    ]);
    // Neither is left behind in the harness's folder.
    const files = await readdir(folder, { recursive: true, withFileTypes: true });
    for (const file of files.filter((entry) => entry.isFile())) {
      const content = await readFile(join(file.parentPath, file.name), "latin1");
      expect(content).not.toMatch(/ghs_|x-access-token/);
    }
    expect(removeSecrets(`Failed with ${github.tokens.write}`)).not.toContain(github.tokens.write);
  });
});

describe("a pull request", () => {
  let commit: string;
  const open = () => integrator.openPullRequest({ ...pushed(commit), ...words });
  const opened = { number: 1, url: "https://github.com/acme/app/pull/1" };
  beforeEach(async () => {
    await download();
    commit = await work(origin.first, edit("README.md", "Hello there\n"));
    await integrator.push(pushed(commit));
  });

  it("is ready for review, against main, and opened only once", async () => {
    expect(await Promise.all([open(), open()])).toEqual([opened, opened]);
    expect(await open()).toEqual(opened);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({
      ...{ ...words, draft: false, base: { ref: "main" }, head: { ref: BRANCH, sha: commit } },
    });
  });

  it("is found when the answer to opening it was lost", async () => {
    let isLost = false;
    const real = github.intercept;
    github.intercept = (asked, _, res) => {
      if (asked !== "POST /repos/acme/app/pulls" || isLost) return false;
      isLost = true;
      github.pulls.push(pullOf(1, BRANCH, commit));
      res.destroy();
      return true;
    };
    await expect(open()).rejects.toMatchObject({ code: "unavailable" });
    github.intercept = real;
    expect(await open()).toEqual(opened);
    expect(github.pulls).toHaveLength(1);
  });

  it("is found when GitHub lists it only after refusing a second one", async () => {
    let lists = 0;
    github.intercept = (asked, _, res) => {
      if (asked !== "GET /repos/acme/app/pulls" || lists++ > 0) return false;
      github.pulls.push(pullOf(1, BRANCH, commit));
      res.writeHead(200).end("[]");
      return true;
    };
    expect(await open()).toEqual(opened);
  });

  it("of another branch, base or fork is not taken for it", async () => {
    const others = [pullOf(1, "artisan/run-10", commit), pullOf(2, BRANCH, commit)];
    others.push({ ...pullOf(3, BRANCH, commit), base: { ref: "next" } });
    if (others[1]) others[1].head.repo = { full_name: "stranger/app" };
    // As if the filter had been ignored.
    github.intercept = (asked, _, res) => {
      if (asked !== "GET /repos/acme/app/pulls") return false;
      res.writeHead(200).end(JSON.stringify(others));
      return true;
    };
    expect(await open()).toEqual(opened);
    expect(github.pulls).toHaveLength(1);
  });

  it("says at once what a person has to put right at GitHub", async () => {
    const answers: [asked: string, status: number, body: object][] = [
      ["POST /repos/acme/app/pulls", 403, { message: "Resource not accessible" }],
      ["POST /repos/acme/app/pulls", 422, { message: "No commits between main and it" }],
      [`GET /repos/acme/app/git/ref/heads/${BRANCH}`, 301, { message: "Moved Permanently" }],
    ];
    for (const [wanted, status, body] of answers) {
      github.intercept = (asked, _, res) => {
        if (asked !== wanted) return false;
        res.writeHead(status).end(JSON.stringify(body));
        return true;
      };
      await expect(open()).rejects.toMatchObject({
        ...{ code: "refused", message: expect.stringMatching(/then resume\.$/) as string },
      });
    }
    github.intercept = () => false;
    github.isInstalled = false;
    app.forgetToken({ id: "repo-1", owner: "acme", name: "app", defaultBranch: "main" }, "write");
    const next = { ...pushed(commit), idempotencyKey: "another" };
    await expect(integrator.push(next)).rejects.toMatchObject({
      ...{ code: "refused", message: expect.stringContaining("not installed") as string },
    });
  });

  it("is not opened again once a person has closed it", async () => {
    github.pulls.push({ ...pullOf(1, BRANCH, commit), state: "closed" });
    await expect(open()).rejects.toMatchObject({
      ...{ code: "refused", message: expect.stringContaining("#1") as string },
    });
    // One for earlier work says nothing about this.
    github.pulls.splice(0, 1, { ...pullOf(1, BRANCH, origin.first), state: "closed" });
    expect((await open()).number).toBe(2);
  });

  it("counts when a person merged it at once, and its branch does not come back", async () => {
    const merged = { state: "closed", merged_at: "2027-01-01T00:00:00Z" } as const;
    github.pulls.push({ ...pullOf(1, BRANCH, commit), ...merged });
    await origin.git("update-ref", "-d", `refs/heads/${BRANCH}`);
    await integrator.push(pushed(commit));
    expect(await tipOf(BRANCH)).toBeUndefined();
    expect(await open()).toEqual(opened);
    expect(github.pulls).toHaveLength(1);
  });

  it("waits until GitHub's API shows the branch that was pushed", async () => {
    let looks = 0;
    github.intercept = (asked, _, res) => {
      if (!asked.includes("/git/ref/heads/") || looks++ > 2) return false;
      if (looks === 1) res.writeHead(404).end("{}");
      else res.writeHead(200).end(JSON.stringify({ object: { sha: origin.first } }));
      return true;
    };
    expect(await open()).toEqual(opened);
  });

  it("is not opened for a branch that someone else has changed or deleted", async () => {
    await origin.git("update-ref", `refs/heads/${BRANCH}`, origin.first);
    await expect(open()).rejects.toMatchObject({ code: "refused" });
    await origin.git("update-ref", "-d", `refs/heads/${BRANCH}`);
    await expect(open()).rejects.toMatchObject({ code: "refused" });
    expect(github.pulls).toEqual([]);
  });
});

describe("the GitHub App", () => {
  const repo = { id: "repo-1", owner: "acme", name: "app", defaultBranch: "main" };

  it("uses a token again until it is about to end", async () => {
    const tokens = () => github.asked.filter((asked) => asked.endsWith("/access_tokens")).length;
    await app.token(repo, "read");
    await app.token(repo, "read");
    expect(tokens()).toBe(1);
    github.tokenLastsMs = 10 * 60_000;
    await app.token(repo, "write");
    await app.token(repo, "write");
    expect(tokens()).toBe(3);
  });

  it("says where it still has to be installed, and tries again later", async () => {
    github.isInstalled = false;
    await expect(app.token(repo, "read")).rejects.toThrow("not installed on acme/app");
    github.isInstalled = true;
    expect(await app.token(repo, "read")).toBe(github.tokens.read);
  });

  it.each([
    [500, {}],
    [429, {}],
    [403, { "x-ratelimit-remaining": "0" }],
    [403, { "retry-after": "60" }],
  ])("counts %i with %o as GitHub being unavailable", async (status, headers) => {
    github.intercept = (_, __, res) => {
      res.writeHead(status, headers).end("{}");
      return true;
    };
    await expect(app.token(repo, "read")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("removes its private key from what is stored, also a part of it", () => {
    const [, first = "", second = ""] = github.privateKey.split("\n");
    expect(removeSecrets(`It says ${second}.`)).toBe("It says [removed].");
    expect(removeSecrets(`${first}\n${second}`)).not.toContain(second);
  });

  it("takes a private key that is all on one line", () => {
    const [head = "", ...lines] = github.privateKey.trim().split("\n");
    const end = lines.pop() ?? "";
    const line = lines.join("");
    const made = new GitHubApp({ id: "1", privateKey: [head, line, end, ""].join("\n") });
    expect(made).toBeInstanceOf(GitHubApp);
    expect(removeSecrets(line)).not.toContain(line.slice(64, 128));
  });

  it("does not quote a private key that it cannot read", () => {
    const make = () => new GitHubApp({ id: "1", privateKey: "-----BEGIN secret-text" });
    expect(make).toThrow("not a valid .pem file");
    expect(make).not.toThrow("secret-text");
  });

  it("gives a download a new token too, and says when GitHub cannot be reached", async () => {
    gitStatus = (token) => (token === github.tokens.read ? 401 : undefined);
    await expect(download()).rejects.toThrow();
    gitStatus = () => 502;
    await expect(download()).rejects.toMatchObject({ code: "unavailable" });
    gitStatus = () => undefined;
    github.tokens = { ...github.tokens, read: "ghs_second_notARealToken_0123456" };
    await download();
    expect(gitAsked.at(-1)?.token).toBe(github.tokens.read);
  });

  it("stops a download that GitHub says is too large, before it begins", async () => {
    github.size = 300_000;
    const load = code.load(
      { provider: "fake", id: "none" },
      { idempotencyKey: "large", repoId: "repo-1" },
    );
    await expect(load).rejects.toThrow("takes up 308 MB, and at most 200 MB");
    expect(gitAsked).toEqual([]);
  });
});
