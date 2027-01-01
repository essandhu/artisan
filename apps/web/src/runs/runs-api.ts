import type { ApiAddresses, MonthBudget, RunList } from "@artisan/core";

import { read, send } from "../api/request.ts";

const PAGE = 50;

/** The newest runs, at least this many if there are. */
export async function readRuns(api: ApiAddresses, count: number): Promise<RunList> {
  const list: RunList = { runs: [], hasMore: true };
  while (list.hasMore && list.runs.length < count) {
    const last = list.runs.at(-1);
    const before = last ? `&before=${last.id}` : "";
    const page = await read<RunList>(api, `/runs?limit=${String(PAGE)}${before}`);
    list.runs.push(...page.runs);
    list.hasMore = page.hasMore;
  }
  return list;
}

export const readMonth = (api: ApiAddresses): Promise<MonthBudget> => read(api, "/month-limit");

export const changeMonthLimit = async (
  api: ApiAddresses,
  key: string,
  microUsd: number,
): Promise<void> => {
  await send(api, "/month-limit", key, { microUsd });
};
