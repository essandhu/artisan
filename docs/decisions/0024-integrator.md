# 24. Push checked work to a branch of its own through a GitHub App, and never by force

**Choice:**
- `Integrator` in `packages/core` is the only way to push code. `GitHubIntegrator` implements it with the harness's copy of the repo ([decision 23](0023-code-transfer.md)) and a GitHub App.
- The workflow pushes only work whose newest check passed. The pull request is open for review at once, and not a draft, because the harness has checked the work by then.
- It pushes only to the run's `artisan/` branch. Any other name, and the repo's default branch, is refused before GitHub is contacted.
- It never forces a push. Before one, it looks at what the branch holds. If that is not from the run, the run pauses and says what to do. GitHub refuses the push if the branch changes at the same moment.
- A retry looks for what is there first. So it finds a branch or a pull request whose answer was lost. GitHub's API may show a new branch a little late, so the harness looks for about ten seconds before it says that someone else changed it. If a person has closed the pull request for this work, the run pauses, and no second one is opened. If they have merged it, the run ends with it, and a deleted branch does not come back.
- A pause or a stop counts until the push begins. After that the pull request is opened anyway. If that fails, the run pauses or stops as asked. It waits for the push to end first, so nothing reaches GitHub after that.
- A run whose changes cancel out pauses for a message, and no empty pull request is opened.
- Work that only a person can unblock pauses the run with the reason `pull_request_blocked`, without more tries. Resuming goes on from there, without a new check.
- Each token is for one repo and lasts an hour. Downloads get one that can only read. The push gets one that can write code and pull requests. Neither can change GitHub Actions files. The app's private key stays in the harness, outside any repo.
- A run that changes a file in `.github/workflows` or `.github/actions`, or an `action.yml` in any folder, pauses before the push and names the file. GitHub runs these for a pushed branch, perhaps with the repo's secrets, and before anyone has reviewed it. If an agent then undoes the change, its work is saved as a commit that follows the one from before the change. GitHub may look at every commit of a push, so an undone change must not stay in the history.
- Before the first download of a repo, the harness refuses one that GitHub says is over the limit.
- A run whose harness changed between the check and the pull request pauses, like any other work that was cut off.

**Why:** A branch of its own and no force mean that a mistake here cannot destroy anyone's work. The rule on `main` at GitHub protects it even if this code is wrong.

**Limits:**
- Workflows also run the repo's scripts and tests, which an agent may change. So a workflow that runs for `artisan/` branches, or for their pull requests, should get no secrets that matter. Artisan cannot check this.
- GitHub may hang without an answer. All tries together can then take about 20 minutes, and a stop waits for them.
- The size that GitHub reports counts all branches, so a repo just over the limit is refused though its main branch alone might fit.
- A run that is stopped after its push leaves its branch on GitHub.
- A repo that was renamed has to be renamed in Artisan too, because redirects are not followed.

**Rejected:**
- A person's own token: it reaches every repo they can, and pull requests would look like theirs, so they could not approve them.
- A draft pull request: someone would have to mark it ready, though nothing is left to do.
- Creating the commits through GitHub's API: what is reviewed would not be the commit that was checked.
- The Octokit library: Artisan needs seven requests, which Node sends by itself.

**Revisit when:** Several tasks join one branch, a run may change GitHub Actions files, or review comments can restart a run.
