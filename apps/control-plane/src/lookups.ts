import { createHash } from "node:crypto";

import {
  MAX_LOOKUP_QUESTION,
  removeSecrets,
  whyNotAsk,
  type Lookups,
  type LookupScope,
  type LookupResult,
  type ModelLedger,
  type WebReader,
} from "@artisan/core";
import {
  beginLookup,
  canLookUp,
  endLostLookup,
  finishLookup,
  readLookupCost,
  readLookupSettings,
  readLookupsOfUnknownCost,
} from "@artisan/db";
import type { Pool } from "pg";

export interface RunLookupsOptions {
  database: Pool;
  /** The same one that the egress proxy has, so that both know what the other is waiting for. */
  ledger: ModelLedger;
  reader: WebReader;
}

type Question = Parameters<Lookups["ask"]>[0];

/**
 * Without the pages of a lookup that failed. If the reader was led to a page that it may not read,
 * its address and title are words that a stranger chose. They stay in the run for people to see.
 */
const forAgent = (result: LookupResult): LookupResult =>
  result.outcome === "failed" ? { ...result, pages: [] } : result;

/**
 * Has the questions of agents looked up. Each is checked, recorded with the pages that were read,
 * and paid for by the attempt that asked. Of the run, the reader gets only the question.
 */
export class RunLookups implements Lookups {
  readonly #options: RunLookupsOptions;
  /** Questions that are being answered now. */
  readonly #open = new Map<string, Promise<LookupResult>>();
  /** Runs that the reader is at work for. */
  readonly #reading = new Set<string>();

  constructor(options: RunLookupsOptions) {
    this.#options = options;
  }

  ask(asked: Question): Promise<LookupResult> {
    const { runId, attemptId } = asked.chargedTo;
    // The sandbox chose the key, so it only counts within its own attempt.
    const key = JSON.stringify([runId, attemptId, asked.idempotencyKey]);
    const lookupId = `lookup-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
    const open = this.#open.get(key);
    if (open) return open;
    const result = this.#answer(asked, lookupId)
      .then(forAgent)
      .finally(() => this.#open.delete(key));
    this.#open.set(key, result);
    return result;
  }

  async #answer({ question: given, chargedTo }: Question, lookupId: string): Promise<LookupResult> {
    const { database } = this.#options;
    const lookup = { ...chargedTo, lookupId };
    const finish = (result: LookupResult) => finishLookup(database, lookup, result);
    const refuse = (reason: string) => finish({ outcome: "refused", reason });

    const question = given.replaceAll("\0", "").toWellFormed().trim();
    // Before it is cut, because half of a secret no longer looks like one.
    const stored = removeSecrets(question).slice(0, MAX_LOOKUP_QUESTION).toWellFormed();
    const settings = await readLookupSettings(database, chargedTo.runId);
    const { scope, perAttempt } = settings;
    // Refused questions count too.
    const begun = await beginLookup(database, lookup, stored || "(nothing)", perAttempt);
    if (begun === "ended") return { outcome: "refused", reason: "This attempt has ended." };
    if (begun === "too_many") {
      const reason =
        perAttempt === 0
          ? "Lookups are turned off for this repo. Go on without."
          : `This attempt has asked the most that it may, which is ${String(perAttempt)}. Go on without.`;
      return { outcome: "refused", reason };
    }
    if (begun !== "begun") {
      // Whoever was answering it is gone, and may have paid for it already.
      const reason = "The answer was lost. Go on without.";
      if (begun.repeat) return begun.repeat;
      await endLostLookup(database, lookupId);
      const cost = (await readLookupCost(database, lookupId)) ?? { microUsd: 0 };
      return finish({ outcome: "failed", reason, pages: [], ...cost });
    }

    const why = whyNotAsk(question);
    if (why !== null) return refuse(why);
    if (!canLookUp(settings)) return refuse("This repo lists no sites to look at.");

    // One lookup can cost more than is held for it. With several at once, each of them could.
    const { runId } = chargedTo;
    if (this.#reading.has(runId)) {
      return refuse("Ask one question at a time. Wait for the answer, and then ask this again.");
    }
    this.#reading.add(runId);
    try {
      // It may have gone over the limit already, and another could do so again.
      if ((await readLookupsOfUnknownCost(database, runId)).length > 0) {
        return await refuse(
          "What an earlier lookup cost is not known, so there are no more in this run. Go on without.",
        );
      }
      return await finish(await this.#read(question, scope, chargedTo, lookupId));
    } finally {
      this.#reading.delete(runId);
    }
  }

  async #read(
    question: string,
    scope: LookupScope,
    chargedTo: Question["chargedTo"],
    id: string,
  ): Promise<LookupResult> {
    const { ledger, reader } = this.#options;
    const { model, maxMicroUsd } = reader;
    const admission = await ledger.start({ id, chargedTo, model, maxMicroUsd, isLookup: true });
    if (!admission.isAllowed) {
      const reason =
        admission.reason === "wait"
          ? "Another request is under way. Ask again once it has ended."
          : "Too little of the budget is left for this. Go on without.";
      return { outcome: "refused", reason };
    }
    const { cost, ...reading } = await reader.read(question, scope);
    try {
      await ledger.end(id, cost);
    } catch (error) {
      console.error("Could not save what a lookup cost:", error);
      // If this fails too, it is done once the attempt is looked at again.
      await endLostLookup(this.#options.database, id).catch(() => undefined);
      return { ...reading, microUsd: maxMicroUsd, isEstimate: true };
    }
    const isEstimate = cost.microUsd > 0 && !cost.tokens;
    return { ...reading, microUsd: cost.microUsd, ...(isEstimate && { isEstimate }) };
  }
}
