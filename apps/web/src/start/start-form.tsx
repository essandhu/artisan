"use client";

import {
  DEFAULT_LIMITS,
  MAX_TEXT,
  MAX_UPLOAD_BYTES,
  type ApiAddresses,
  type Limits,
  type RepoSummary,
  type RunInput,
} from "@artisan/core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, type ReactNode } from "react";

import { parseCount } from "../run/limits-form.tsx";
import { newKey } from "../run/new-key.ts";
import columns from "../run/run-screen.module.css";
import { LOOKUP_WARNING, needsOf, parseMoney, problemWith, tooLong } from "../run/words.ts";
import { buttonClass } from "../ui/button.ts";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import {
  changeDraft,
  clearDraft,
  readDraft,
  startRun,
  upload,
  useStartDraft,
  type Added,
  type AddedFile,
} from "./start-draft.ts";
import { repoPath } from "../repos/repo-path.ts";
import { formatSize, lookupsOf, readIssue } from "./start-words.ts";
import styles from "./start-form.module.css";

const fullName = ({ owner, name }: RepoSummary) => `${owner}/${name}`;

const MAX_INPUTS = 50;
/** A run that has not started has used nothing. */
const UNUSED = {
  ...{ spentMicroUsd: 0, estimateMicroUsd: 0, workedMs: 0, sandboxes: 0 },
  limits: DEFAULT_LIMITS,
};

export function StartForm(props: {
  api: ApiAddresses;
  repos: RepoSummary[];
  firstRepo: RepoSummary;
}) {
  const { api, repos } = props;
  const router = useRouter();
  const id = useId();
  const { text, added, repoId, money, minutes, issue, problem, isSending, startedRunId } =
    useStartDraft();
  const setAdded = (change: (now: Added[]) => Added[]) => {
    changeDraft({ added: change(readDraft().added) });
  };
  const setIssue = (next: typeof issue) => {
    changeDraft({ issue: next });
  };
  useEffect(() => {
    if (startedRunId === null) return;
    router.push(`/runs/${startedRunId}`);
    return clearDraft;
  }, [startedRunId, router]);
  const words = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const issueButton = useRef<HTMLButtonElement>(null);
  const issueField = useRef<HTMLInputElement>(null);
  const addedHeading = useRef<HTMLHeadingElement>(null);
  useKeptFocus(addedHeading);
  // What was wrong can be right by the time that someone comes back.
  useEffect(
    () => () => {
      changeDraft({ problem: null });
    },
    [],
  );

  const repo = repos.find((one) => one.id === repoId) ?? props.firstRepo;
  // Another repo can be the first one later, and this is what the person saw and wrote for.
  useEffect(() => {
    if (repoId !== repo.id) changeDraft({ repoId: repo.id });
  }, [repoId, repo.id]);
  const repoName = fullName(repo);
  const files = added.filter((one) => one.kind === "file");
  /** The same number is another issue in another repo. */
  const isElsewhere = (one: Added) => one.kind === "issue" && one.repo.id !== repo.id;

  const addFiles = (chosen: File[]) => {
    for (const file of chosen) {
      const fileId = newKey();
      const isTooLarge = file.size > MAX_UPLOAD_BYTES;
      const state: AddedFile["state"] = isTooLarge
        ? { is: "failed", why: "An image or a file can have up to 5 MB.", canRetry: false }
        : { is: "uploading" };
      setAdded((now) => [...now, { kind: "file", id: fileId, file, state }]);
      if (!isTooLarge) void upload(api, fileId, file);
    }
  };

  const closeIssue = () => {
    setIssue(null);
    issueButton.current?.focus();
  };
  const addIssue = () => {
    const found = readIssue(issue?.typed ?? "", repo);
    const isThere =
      "number" in found &&
      added.some((one) => one.kind === "issue" && one.number === found.number && !isElsewhere(one));
    if ("problem" in found || isThere) {
      const why = "problem" in found ? found.problem : "This issue is added already.";
      setIssue({ typed: issue?.typed ?? "", problem: why });
      issueField.current?.focus();
      return;
    }
    setAdded((now) => [...now, { kind: "issue", id: newKey(), repo, number: found.number }]);
    closeIssue();
  };

  const lengthProblem = tooLong("The description", text.trim(), MAX_TEXT);
  /** What is missing before a brief can be written, or null. */
  const whyNot = (limits: { [K in keyof Limits]: Limits[K] | null }): string | null => {
    if (issue && issue.typed.trim() !== "") return "Add the issue first, or close its field.";
    if (text.trim() === "" && added.length === 0) {
      return "Describe what should be built, or add an image, a file or an issue.";
    }
    if (lengthProblem !== null) return lengthProblem;
    if (files.some(({ state }) => state.is === "uploading")) {
      return "Wait until every file is uploaded.";
    }
    if (files.some(({ state }) => state.is === "failed")) {
      return "Remove the files that could not be added, or try them again.";
    }
    if (added.some(isElsewhere)) {
      return `Remove the issues of other repos. A run can only use issues of ${repoName}.`;
    }
    if (added.length + 1 > MAX_INPUTS) {
      return `A run can start from up to ${String(MAX_INPUTS - 1)} images, files and issues.`;
    }
    return problemWith(limits, UNUSED, needsOf("agent"));
  };

  const submit = async () => {
    if (isSending) return;
    const limits = {
      microUsd: parseMoney(money),
      minutes: parseCount(minutes),
      sandboxes: DEFAULT_LIMITS.sandboxes,
    };
    const why = whyNot(limits);
    changeDraft({ problem: why });
    if (why !== null) {
      const isEmpty = text.trim() === "" && added.length === 0 && !issue?.typed;
      if (isEmpty || why === lengthProblem) words.current?.focus();
      return;
    }
    const inputs: RunInput[] = [
      ...(text.trim() === "" ? [] : [{ kind: "text" as const, text: text.trim() }]),
      ...added.flatMap((one): RunInput[] =>
        one.kind === "issue"
          ? [{ kind: "github-issue", repo: fullName(one.repo), number: one.number }]
          : one.state.is === "ready"
            ? [one.state.input]
            : [],
      ),
    ];
    await startRun(api, { repoId: repo.id, inputs, limits: limits as Limits });
  };

  return (
    <form
      className={styles.start}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className={styles.field}>
        <label htmlFor={`${id}-text`}>Describe it</label>
        <textarea
          ref={words}
          id={`${id}-text`}
          rows={4}
          value={text}
          onChange={(event) => {
            changeDraft({ text: event.target.value });
          }}
        />
      </div>

      <div className={columns.columns}>
        <section aria-labelledby={`${id}-added`} className={styles.section}>
          <h2 ref={addedHeading} id={`${id}-added`} tabIndex={-1}>
            Images, files and issues
          </h2>
          <ul>
            {added.map((one) => {
              const isOther = isElsewhere(one);
              const name =
                one.kind === "file"
                  ? one.file.name
                  : `Issue #${String(one.number)}${isOther ? ` of ${fullName(one.repo)}` : ""}`;
              const state = one.kind === "file" ? one.state : null;
              return (
                <li key={one.id} className={styles.row}>
                  <div>
                    <p>{name}</p>
                    <p className={styles.about} data-failed={isOther || state?.is === "failed"}>
                      {one.kind === "file"
                        ? aboutFile(one)
                        : isOther
                          ? `This issue is in ${fullName(one.repo)}, and the run is for ${repoName}.`
                          : `From ${repoName}, with its comments, without its pictures`}
                    </p>
                  </div>
                  <div className={styles.buttons}>
                    {one.kind === "file" && state?.is === "failed" && state.canRetry && (
                      <button
                        type="button"
                        className={buttonClass("outline")}
                        aria-label={`Try again: ${name}`}
                        onClick={() => void upload(api, one.id, one.file)}
                      >
                        Try again
                      </button>
                    )}
                    <button
                      type="button"
                      className={buttonClass("quiet")}
                      aria-label={`Remove ${name}`}
                      onClick={() => {
                        setAdded((now) => now.filter((other) => other !== one));
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className={styles.actions}>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addFiles([...(event.target.files ?? [])]);
                // So that the same file can be chosen again after it was removed.
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className={buttonClass("outline")}
              onClick={() => picker.current?.click()}
            >
              Add images or files
            </button>
            <button
              ref={issueButton}
              type="button"
              className={buttonClass("outline")}
              aria-expanded={issue !== null}
              onClick={() => {
                setIssue(issue ? null : { typed: "", problem: null });
              }}
            >
              Add an issue
            </button>
          </div>
          {issue && (
            <div className={styles.issue}>
              <label htmlFor={`${id}-issue`}>Number or address of an issue in {repoName}</label>
              <div>
                <input
                  ref={issueField}
                  id={`${id}-issue`}
                  value={issue.typed}
                  autoComplete="off"
                  autoFocus
                  aria-describedby={`${id}-issue-problem`}
                  aria-invalid={issue.problem !== null}
                  onChange={(event) => {
                    setIssue({ typed: event.target.value, problem: null });
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Escape") closeIssue();
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addIssue();
                  }}
                />
                <button type="button" className={buttonClass("accent")} onClick={addIssue}>
                  Add
                </button>
                <button type="button" className={buttonClass("outline")} onClick={closeIssue}>
                  Cancel
                </button>
              </div>
              <p id={`${id}-issue-problem`} role="alert" className={styles.problem}>
                {issue.problem}
              </p>
            </div>
          )}
          <p role="status" className={styles.warning}>
            {files.length > 0 && (
              <>
                <strong>Check images and PDFs for passwords and keys.</strong> Artisan removes known
                kinds of secret from text, but can’t find them in an image or a PDF. Claude and the
                agent will see all of it.
              </>
            )}
          </p>
        </section>

        <section aria-labelledby={`${id}-settings`} className={styles.section}>
          <h2 id={`${id}-settings`}>Settings for this run</h2>
          <Setting label="Repo" htmlFor={`${id}-repo`}>
            <select
              id={`${id}-repo`}
              value={repo.id}
              onChange={(event) => {
                changeDraft({
                  repoId: event.target.value,
                  // What was wrong with an issue, or missing, may be right for this repo.
                  issue: issue && { ...issue, problem: null },
                  problem: null,
                });
              }}
            >
              {repos.map(({ id, owner, name }) => (
                <option key={id} value={id}>
                  {owner}/{name}
                </option>
              ))}
            </select>
          </Setting>
          <Setting label="Budget" htmlFor={`${id}-money`}>
            <input
              id={`${id}-money`}
              value={money}
              inputMode="decimal"
              autoComplete="off"
              onChange={(event) => {
                changeDraft({ money: event.target.value });
              }}
            />
          </Setting>
          <Setting label="Working time, in minutes" htmlFor={`${id}-minutes`}>
            <input
              id={`${id}-minutes`}
              value={minutes}
              inputMode="numeric"
              autoComplete="off"
              onChange={(event) => {
                changeDraft({ minutes: event.target.value });
              }}
            />
          </Setting>
          <div className={styles.row}>
            <div>
              <p className={styles.name}>Web search</p>
              <p className={styles.about}>{lookupsOf(repo)}</p>
            </div>
            <Link className={buttonClass("outline")} href={repoPath(repo.id)}>
              Change for this repo
            </Link>
          </div>
          <p className={styles.note}>
            Writing the brief is paid from the budget. You can change the budget and the time again
            before you approve. {repo.lookups && LOOKUP_WARNING}
          </p>
          <p role="alert" className={styles.problem}>
            {problem}
          </p>
          {problem?.includes("Raise the monthly limit") === true && (
            <p className={styles.note}>
              <Link href="/runs">Raise it on the page with all runs</Link>
            </p>
          )}
          <button type="submit" className={buttonClass("accent")}>
            {isSending ? "Starting" : "Write the brief"}
          </button>
        </section>
      </div>
    </form>
  );
}

function Setting(props: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <label htmlFor={props.htmlFor} className={styles.name}>
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

function aboutFile({ file, state }: AddedFile): string {
  if (state.is === "failed") return state.why;
  if (state.is === "uploading") return "Uploading";
  const { kind, artifact } = state.input;
  const what =
    kind === "image" ? "Image" : artifact.mediaType === "application/pdf" ? "PDF" : "Text file";
  return `${what}, ${formatSize(file.size)}`;
}
