/**
 * Takes a run's checked work to the repo it is for. Nothing else in the harness can push code.
 *
 * Both calls look at what is already there, so a retry finds the branch or the pull request of an
 * earlier try, also one whose answer was lost. Both must end by themselves within minutes, and leave
 * nothing under way, because the run waits for that before it pauses or stops.
 */
export interface Integrator {
  /** Puts a commit on the run's own branch. Never overwrites a change that someone else made. */
  push(work: PushedWork): Promise<void>;
  /** Opens a pull request for a branch that was pushed, ready for review. */
  openPullRequest(work: PushedWork & { title: string; body: string }): Promise<PullRequest>;
}

export interface PushedWork {
  idempotencyKey: string;
  repoId: string;
  branch: string;
  commit: string;
  /**
   * The first commit that the run made. Its parent is the repo's own, and the work builds on that.
   * The work need not build on this commit, because a later one can replace it.
   */
  firstCommit: string;
}

export interface PullRequest {
  number: number;
  url: string;
}

export type IntegratorErrorCode = "refused" | "no_changes" | "unavailable";

/**
 * `refused` means that trying again does not help until a person has done something, and the message
 * tells them what. `no_changes` is the same, for work that leaves the repo as it was. `unavailable` means that the service may work on a retry.
 */
export class IntegratorError extends Error {
  override readonly name = "IntegratorError";
  readonly code: IntegratorErrorCode;

  constructor(code: IntegratorErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
