import type { ApiAddresses, Commands, RepoSummary, UploadInput } from "@artisan/core";

import { read, send } from "../api/request.ts";

export const readRepos = (api: ApiAddresses): Promise<RepoSummary[]> => read(api, "/repos");

/** `id` is the idempotency key, so the same upload can be tried again. */
export const uploadFile = async (api: ApiAddresses, id: string, file: File): Promise<UploadInput> =>
  (await (
    await send(api, `/uploads?name=${encodeURIComponent(file.name)}`, id, file)
  ).json()) as UploadInput;

/** `runId` is the idempotency key, so a run is created once, however often this is sent. */
export const createRun = async (
  api: ApiAddresses,
  runId: string,
  run: Commands["create"],
): Promise<void> => {
  await send(api, "/runs", runId, run);
};
