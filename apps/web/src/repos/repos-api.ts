import type { ApiAddresses, NewRepo, RepoDetails, RepoSettings } from "@artisan/core";

import { read, RefusedError, send } from "../api/request.ts";

const pathOf = (id: string) => `/repos/${encodeURIComponent(id)}`;

/** "missing" when there is no such repo. */
export async function readRepo(api: ApiAddresses, id: string): Promise<RepoDetails | "missing"> {
  try {
    return await read<RepoDetails>(api, pathOf(id));
  } catch (error) {
    if (error instanceof RefusedError) return "missing";
    throw error;
  }
}

/** Returns the repo's id. */
export const addRepo = async (api: ApiAddresses, key: string, repo: NewRepo): Promise<string> =>
  ((await (await send(api, "/repos", key, repo)).json()) as { id: string }).id;

export const changeRepo = async (
  api: ApiAddresses,
  key: string,
  id: string,
  change: { version: number; settings: RepoSettings },
): Promise<void> => {
  await send(api, pathOf(id), key, change);
};
