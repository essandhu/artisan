import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitCode, GitHubIntegrator, type GitHubApp } from "@artisan/control-plane";
import type { Queryable, RepoView } from "@artisan/db";
import { FakeSandboxProvider, type FakeProgram } from "@artisan/sandbox";
import { z } from "zod";

const FILE = "artisan-trial.md";

/** Says what an agent's sandbox would after the agent added one small file. */
const addsFile =
  (content: string): FakeProgram =>
  (process) => {
    if (!process.args.includes("save")) return 0;
    const files = [{ path: FILE, mode: "100644", size: Buffer.byteLength(content) }];
    process.stdout(`${JSON.stringify({ files, deleted: [] })}\n${content}`);
    return 0;
  };

/**
 * Takes one small file through the real way to a pull request, twice, and looks at the rules of the
 * default branch. Uses no model and no sandbox. Returns how many of its checks went wrong.
 */
export async function tryPullRequest(
  app: GitHubApp,
  { owner, name }: Pick<RepoView, "owner" | "name">,
  say: (line: string) => void,
  url?: (repo: RepoView) => string,
): Promise<number> {
  let problems = 0;
  const check = (isRight: boolean, right: string, wrong: string) => {
    if (!isRight) problems++;
    say(isRight ? `OK     ${right}` : `WRONG  ${wrong}`);
  };
  const ask = async <T>(path: string, shape: z.ZodType<T>): Promise<T> => {
    const { status, body } = await app.request(repo, "read", "GET", path);
    if (status !== 200) throw new Error(`GitHub answered ${String(status)} for ${path}`);
    return shape.parse(body);
  };

  const repo: RepoView = { id: "trial", owner, name, defaultBranch: "main" };
  repo.defaultBranch = (await ask("", z.object({ default_branch: z.string() }))).default_branch;
  const main = repo.defaultBranch;
  const readMain = async () =>
    (await ask(`/git/ref/heads/${main}`, z.object({ object: z.object({ sha: z.string() }) })))
      .object.sha;
  const before = await readMain();

  // The only two questions that are asked of it are which repo this is, and whether it is in use.
  const database = {
    query: () => Promise.resolve({ rows: [repo], rowCount: 1 }),
  } as unknown as Queryable;
  const folder = await mkdtemp(join(tmpdir(), "artisan-trial-"));
  const id = randomUUID().slice(0, 8);
  const sandboxes = new FakeSandboxProvider({
    programs: {
      node: addsFile(
        `# Artisan trial ${id}\n\nA person tried whether Artisan can open a pull request here. Close it and delete its branch.\n`,
      ),
    },
  });
  const address = url && { url };
  const code = new GitCode({
    ...{ sandboxes, database, folder, ...address },
    token: (of) => app.token(of, "read"),
    forgetToken: (of) => {
      app.forgetToken(of, "read");
    },
    size: (of) => app.sizeOf(of),
  });
  try {
    const sandbox = await sandboxes.create({
      source: { kind: "image", name: "none" },
      resources: { cpus: 1, memoryGb: 1 },
      network: { allowedHosts: [], injectedCredentials: [] },
      maxMinutes: 10,
      idempotencyKey: id,
    });
    const branch = `artisan/trial-${id}`;
    const about = { repoId: repo.id, branch };
    await code.load(sandbox, { ...about, idempotencyKey: `${id}/load` });
    const saved = await code.save(sandbox, { ...about, idempotencyKey: `${id}/save` });
    if (!saved) throw new Error(`The repo already has this ${FILE}`);
    const { commit } = saved;
    say(`OK     Downloaded ${owner}/${name} and made a commit`);

    const work = { ...about, idempotencyKey: id, commit, firstCommit: commit };
    const open = async () => {
      // A new one each time, as after a restart.
      const integrator = new GitHubIntegrator({ app, code, database, ...address });
      await integrator.push(work);
      return integrator.openPullRequest({
        ...work,
        title: `Artisan trial ${id}`,
        body: "A person tried whether Artisan can open a pull request here. Close it and delete its branch.",
      });
    };
    const first = await open();
    say(`OK     Opened ${first.url}`);
    const second = await open();
    check(
      second.number === first.number,
      "Trying again found the same pull request",
      `Trying again opened another: ${second.url}`,
    );
  } finally {
    code.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  }
  check((await readMain()) === before, `${main} did not change`, `${main} changed meanwhile`);

  const rules = await ask(
    `/rules/branches/${main}`,
    z.array(
      z.object({
        type: z.string(),
        parameters: z.object({ required_approving_review_count: z.number().optional() }).optional(),
      }),
    ),
  );
  const approvals = rules
    .filter(({ type }) => type === "pull_request")
    .map(({ parameters }) => parameters?.required_approving_review_count ?? 0);
  check(
    Math.max(0, ...approvals) >= 1,
    `${main} only takes pull requests that a person approved`,
    `${main} has no active rule that requires a pull request with an approval`,
  );
  return problems;
}
