import type { ApiAddresses, RepoDetails } from "@artisan/core";

import { RefusedError, whyNotSent } from "../api/request.ts";
import { newKey } from "../run/new-key.ts";
import { createStore, type Store } from "../ui/store.ts";
import { addRepo, changeRepo, readRepo } from "./repos-api.ts";
import {
  isSame,
  mergeTyped,
  NO_SETTINGS,
  readRepoName,
  readTyped,
  typedFrom,
  type Notes,
  type TypedSettings,
} from "./typed-settings.ts";

/** What a person is doing with the settings of a repo, or with a repo that they add. */
export interface OpenSettings {
  /** What was last read or saved. Null for a repo that is being added. */
  saved: RepoDetails | null;
  /** The name of a repo that is being added. */
  name: string;
  typed: TypedSettings;
  nameProblem: string | null;
  problems: Notes;
  /** What someone else saved in the meantime. */
  notes: Notes;
  /** Why it was not saved. */
  refusal: string | null;
  isSaving: boolean;
  isSaved: boolean;
  /** Kept with what it was sent for, so that trying the same again changes nothing twice. */
  sent: { key: string; body: string } | null;
  /** The repo that was added. */
  addedId: string | null;
}

const NOTHING_SAID = {
  ...{ nameProblem: null, problems: {}, notes: {}, refusal: null, isSaved: false },
};
const NEW: OpenSettings = {
  ...{ saved: null, name: "", typed: NO_SETTINGS, ...NOTHING_SAID },
  ...{ isSaving: false, sent: null, addedId: null },
};

/** By the repo's id. A new one has none. */
export const NEW_REPO = "";
const stores = new Map<string, Store<OpenSettings | null>>();
const storeOf = (id: string) => {
  const store = stores.get(id) ?? createStore<OpenSettings | null>(id === NEW_REPO ? NEW : null);
  stores.set(id, store);
  return store;
};
/** Null until the repo was read. */
export const useOpenSettings = (id: string): OpenSettings | null => storeOf(id).use();

const change = (id: string, next: Partial<OpenSettings>) => {
  const store = storeOf(id);
  const now = store.get();
  if (now) store.set({ ...now, ...next });
};
export const forgetNewRepo = (): void => {
  storeOf(NEW_REPO).set(NEW);
};

export const isChanged = ({ saved, typed }: OpenSettings): boolean =>
  saved !== null && !isSame(typed, typedFrom(saved.settings));

/** Shows what was read. What this person changed earlier, and did not save, stays. */
export function openSettings(newest: RepoDetails): void {
  const now = storeOf(newest.id).get();
  if (now?.isSaving) return;
  if (!now?.saved) {
    storeOf(newest.id).set({ ...NEW, saved: newest, typed: typedFrom(newest.settings) });
    return;
  }
  // A read that began before a save can arrive after it.
  if (newest.version <= now.saved.version) return;
  const { typed, notes } = mergeTyped(
    typedFrom(now.saved.settings),
    now.typed,
    typedFrom(newest.settings),
  );
  change(newest.id, { saved: newest, typed, ...NOTHING_SAID, notes: { ...now.notes, ...notes } });
}

export function type(id: string, typed: Partial<TypedSettings>): void {
  const now = storeOf(id).get();
  if (!now || now.isSaving) return;
  const problems = Object.fromEntries(
    Object.entries(now.problems).filter(([field]) => !Object.hasOwn(typed, field)),
  );
  change(id, { typed: { ...now.typed, ...typed }, problems, isSaved: false });
}
export function typeName(name: string): void {
  if (!storeOf(NEW_REPO).get()?.isSaving) change(NEW_REPO, { name, nameProblem: null });
}
export function undoChanges(id: string): void {
  const now = storeOf(id).get();
  if (!now?.saved || now.isSaving) return;
  change(id, { typed: typedFrom(now.saved.settings), ...NOTHING_SAID });
}

/** What was said about the last save can be wrong by the time that someone comes back. */
export const leaveSettings = (id: string): void => {
  change(id, { refusal: null, isSaved: false });
};

const sentFor = ({ sent }: OpenSettings, body: string) =>
  sent?.body === body ? sent : { key: newKey(), body };

/** Goes on while the person is on another page. Says whether every field could be read. */
export async function saveSettings(api: ApiAddresses, id: string): Promise<boolean> {
  const now = storeOf(id).get();
  if (!now?.saved || now.isSaving) return true;
  const { settings, problems } = readTyped(now.typed, now.saved.settings);
  if (!settings) {
    change(id, { ...NOTHING_SAID, notes: now.notes, problems });
    return false;
  }
  const { saved } = now;
  const body = { version: saved.version, settings };
  const sent = sentFor(now, JSON.stringify(body));
  change(id, { sent, isSaving: true, isSaved: false, problems: {}, refusal: null });
  try {
    await changeRepo(api, sent.key, id, body);
    const mine = { ...saved, version: saved.version + 1, settings };
    // Someone may have saved after this, and then an answer that got lost arrives late.
    const newest = await readRepo(api, id).catch(() => mine);
    const shown = newest === "missing" ? mine : newest;
    const typed = typedFrom(shown.settings);
    change(id, { ...NOTHING_SAID, saved: shown, typed, isSaving: false, isSaved: true });
  } catch (error) {
    change(id, { isSaving: false, refusal: whyNotSent(error) });
    if (!(error instanceof RefusedError) || error.code !== "stale_repo") return true;
    const newest = await readRepo(api, id).catch(() => "missing" as const);
    if (newest === "missing") return true;
    openSettings(newest);
    change(id, { refusal: error.message });
  }
  return true;
}

/** The same for a repo that is being added. */
export async function saveNewRepo(api: ApiAddresses): Promise<boolean> {
  const now = storeOf(NEW_REPO).get();
  if (!now || now.isSaving) return true;
  const name = readRepoName(now.name);
  const { settings, problems } = readTyped(now.typed);
  if (!name || !settings) {
    const nameProblem = name ? null : "Enter the repo’s owner and name, such as acme/website.";
    change(NEW_REPO, { ...NOTHING_SAID, nameProblem, problems: problems ?? {} });
    return false;
  }
  const repo = { ...name, settings };
  const sent = sentFor(now, JSON.stringify(repo));
  change(NEW_REPO, { ...NOTHING_SAID, sent, isSaving: true });
  try {
    const addedId = await addRepo(api, sent.key, repo);
    // The form stays as it is until the repo's page is there.
    if (storeOf(NEW_REPO).isShown) change(NEW_REPO, { addedId });
    else forgetNewRepo();
  } catch (error) {
    change(NEW_REPO, { isSaving: false, refusal: whyNotSent(error) });
  }
  return true;
}
