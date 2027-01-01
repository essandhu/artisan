import { expect, it } from "vitest";

import { GitHubApp } from "@artisan/control-plane";

import { tryPullRequest } from "../dev/try-pull-request.ts";
import { pretendGitHub } from "./github.ts";
import { createOrigin } from "./origin.ts";

it("opens one pull request, and says whether main is protected", async () => {
  const origin = await createOrigin({ "README.md": "Hello\n" });
  await origin.git("config", "http.receivepack", "true");
  const served = await origin.serve();
  const github = await pretendGitHub(
    async (branch) =>
      (await origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`)) ||
      undefined,
  );
  try {
    const app = new GitHubApp({
      ...{ id: "Iv1.app", privateKey: github.privateKey, apiUrl: github.url },
    });
    const run = async () => {
      const said: string[] = [];
      const repo = { owner: "acme", name: "app" };
      const problems = await tryPullRequest(
        app,
        repo,
        (line) => said.push(line),
        () => served.url,
      );
      return { problems, said: said.join("\n") };
    };
    const unprotected = await run();
    expect(unprotected.said).toContain("Trying again found the same pull request");
    expect(unprotected.said).toContain("WRONG  main has no active rule");
    expect(unprotected.problems).toBe(1);
    expect(github.pulls).toHaveLength(1);

    github.rules = [
      { type: "pull_request", parameters: { required_approving_review_count: 1 } },
      { type: "deletion" },
    ];
    expect((await run()).problems).toBe(0);
    const files = await origin.git(
      "show",
      "--name-only",
      "--format=",
      github.pulls[1]?.head.sha ?? "",
    );
    expect(files).toBe("artisan-trial.md");
  } finally {
    github.close();
    served.close();
    await origin.remove();
  }
});
