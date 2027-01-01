"use client";

import {
  DEFAULT_LIMITS,
  MAX_TEXT,
  MAX_UPLOAD_BYTES,
  type ApiAddresses,
  type Limits,
  type RepoSummary,
  type RunInput,
  type UploadInput,
} from "@artisan/core";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type ReactNode } from "react";

import { parseCount } from "../run/limits-form.tsx";
import { newKey } from "../run/new-key.ts";
import columns from "../run/run-screen.module.css";
import {
  formatMoney,
  LOOKUP_WARNING,
  needsOf,
  parseMoney,
  problemWith,
  tooLong,
} from "../run/words.ts";
import { buttonClass } from "../ui/button.ts";
import { useKeptFocus } from "../ui/use-kept-focus.ts";
import { createRun, StartRefusedError, uploadFile } from "./start-api.ts";
import { formatSize, lookupsOf, readIssue } from "./start-words.ts";
import styles from "./start-form.module.css";

interface AddedFile {
  kind: "file";
  /** Also its idempotency key. */
  id: string;
  file: File;
  state:
    | { is: "uploading" }
    | { is: "ready"; input: UploadInput }
    | { is: "failed"; why: string; canRetry: boolean };
}
type Added = AddedFile | { kind: "issue"; id: string; repo: RepoSummary; number: number };

const fullName = ({ owner, name }: RepoSummary) => `${owner}/${name}`;

const MAX_INPUTS = 50;
const NOT_SENT = "That didn’t go through. Please try again.";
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
  const [text, setText] = useState("");
  const [added, setAdded] = useState<Added[]>([]);
  const [repoId, setRepoId] = useState(props.firstRepo.id);
  const [money, setMoney] = useState(formatMoney(DEFAULT_LIMITS.microUsd));
  const [minutes, setMinutes] = useState(String(DEFAULT_LIMITS.minutes));
  const [issue, setIssue] = useState<{ typed: string; problem: string | null } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  /** Kept with what it was sent for, so that trying the same again cannot start two runs. */
  const sent = useRef<{ runId: string; body: string } | null>(null);
  const words = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const issueButton = useRef<HTMLButtonElement>(null);
  const issueField = useRef<HTMLInputElement>(null);
  const addedHeading = useRef<HTMLHeadingElement>(null);
  useKeptFocus(addedHeading);

  const repo = repos.find((one) => one.id === repoId) ?? props.firstRepo;
  const repoName = fullName(repo);
  const files = added.filter((one) => one.kind === "file");
  /** The same number is another issue in another repo. */
  const isElsewhere = (one: Added) => one.kind === "issue" && one.repo.id !== repo.id;

  const setState = (fileId: string, state: AddedFile["state"]) => {
    setAdded((now) =>
      now.map((one) => (one.kind === "file" && one.id === fileId ? { ...one, state } : one)),
    );
  };
  const upload = async (fileId: string, file: File) => {
    setState(fileId, { is: "uploading" });
    try {
      setState(fileId, { is: "ready", input: await uploadFile(api, fileId, file) });
    } catch (error) {
      const isRefused = error instanceof StartRefusedError;
      const why = isRefused ? error.message : "It could not be uploaded.";
      setState(fileId, { is: "failed", why, canRetry: !isRefused });
    }
  };
  const addFiles = (chosen: File[]) => {
    for (const file of chosen) {
      const fileId = newKey();
      const isTooLarge = file.size > MAX_UPLOAD_BYTES;
      const state: AddedFile["state"] = isTooLarge
        ? { is: "failed", why: "An image or a file can have up to 5 MB.", canRetry: false }
        : { is: "uploading" };
      setAdded((now) => [...now, { kind: "file", id: fileId, file, state }]);
      if (!isTooLarge) void upload(fileId, file);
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
    setProblem(why);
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
    const run = { repoId: repo.id, inputs, limits: limits as Limits };
    const body = JSON.stringify(run);
    if (sent.current?.body !== body) sent.current = { runId: newKey(), body };
    setIsSending(true);
    try {
      const { runId } = await createRun(api, sent.current.runId, run);
      // It stays as it is until the run's page is there.
      router.push(`/runs/${runId}`);
    } catch (error) {
      setIsSending(false);
      setProblem(error instanceof StartRefusedError ? error.message : NOT_SENT);
    }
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
            setText(event.target.value);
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
                        onClick={() => void upload(one.id, one.file)}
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
                setRepoId(event.target.value);
                // What was wrong with an issue, or missing, may be right for this repo.
                setIssue((now) => now && { ...now, problem: null });
                setProblem(null);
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
                setMoney(event.target.value);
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
                setMinutes(event.target.value);
              }}
            />
          </Setting>
          <div className={styles.row}>
            <div>
              <p className={styles.name}>Web search</p>
              <p className={styles.about}>{lookupsOf(repo)}</p>
            </div>
          </div>
          <p className={styles.note}>
            Writing the brief is paid from the budget. You can change the budget and the time again
            before you approve. {repo.lookups && LOOKUP_WARNING}
          </p>
          <p role="alert" className={styles.problem}>
            {problem}
          </p>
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
