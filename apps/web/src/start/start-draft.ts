import {
  DEFAULT_LIMITS,
  type ApiAddresses,
  type Commands,
  type RepoSummary,
  type UploadInput,
} from "@artisan/core";
import { RefusedError, whyNotSent } from "../api/request.ts";
import { newKey } from "../run/new-key.ts";
import { formatMoney } from "../run/words.ts";
import { createStore } from "../ui/store.ts";
import { createRun, uploadFile } from "./start-api.ts";

export interface AddedFile {
  kind: "file";
  /** Also its idempotency key. */
  id: string;
  file: File;
  state:
    | { is: "uploading" }
    | { is: "ready"; input: UploadInput }
    | { is: "failed"; why: string; canRetry: boolean };
}
export type Added = AddedFile | { kind: "issue"; id: string; repo: RepoSummary; number: number };

/** All that someone has put into the start page. */
export interface StartDraft {
  text: string;
  added: Added[];
  /** Null for the first repo there is. */
  repoId: string | null;
  money: string;
  minutes: string;
  /** The open field for an issue. */
  issue: { typed: string; problem: string | null } | null;
  problem: string | null;
  isSending: boolean;
  /** Kept with what it was sent for, so that trying the same again cannot start two runs. */
  sent: { runId: string; body: string } | null;
  /** The run that came of it, once there is one. */
  startedRunId: string | null;
}

const EMPTY: StartDraft = {
  ...{ text: "", added: [], repoId: null, issue: null },
  ...{ money: formatMoney(DEFAULT_LIMITS.microUsd), minutes: String(DEFAULT_LIMITS.minutes) },
  ...{ problem: null, isSending: false, sent: null, startedRunId: null },
};

const store = createStore(EMPTY);
export const readDraft = store.get;
export const useStartDraft = store.use;
export function changeDraft(change: Partial<StartDraft>): void {
  store.set({ ...store.get(), ...change });
}
export const clearDraft = (): void => {
  store.set(EMPTY);
};

/** Goes on while the person is on another page. */
export async function upload(api: ApiAddresses, id: string, file: File): Promise<void> {
  const setState = (state: AddedFile["state"]) => {
    changeDraft({
      added: readDraft().added.map((one) =>
        one.kind === "file" && one.id === id ? { ...one, state } : one,
      ),
    });
  };
  setState({ is: "uploading" });
  try {
    setState({ is: "ready", input: await uploadFile(api, id, file) });
  } catch (error) {
    const isRefused = error instanceof RefusedError;
    const why = isRefused ? error.message : "It could not be uploaded.";
    setState({ is: "failed", why, canRetry: !isRefused });
  }
}

/** Goes on too. Someone who is on another page by then is left there. */
export async function startRun(api: ApiAddresses, run: Commands["create"]): Promise<void> {
  const body = JSON.stringify(run);
  const before = readDraft().sent;
  const sent = before?.body === body ? before : { runId: newKey(), body };
  changeDraft({ sent, isSending: true });
  try {
    await createRun(api, sent.runId, run);
    // The form stays as it is until the run's page is there.
    if (store.isShown) changeDraft({ startedRunId: sent.runId });
    else clearDraft();
  } catch (error) {
    changeDraft({ isSending: false, problem: whyNotSent(error) });
  }
}
