import { createHash, randomUUID } from "node:crypto";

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
import { beginLookup, canLookUp, finishLookup, readLookupSettings } from "@artisan/db";
import type { Pool } from "pg";

export interface RunLookupsOptions {
  database: Pool;
  /** The same one that the egress proxy has, so that both know what the other is waiting for. */
  ledger: ModelLedger;
  reader: WebReader;
}

type Question = Parameters<Lookups["ask"]>[0];

/**
 * Has the questions of agents looked up. Each is checked, recorded with the pages that were read,
 * and paid for by the attempt that asked. Of the run, the reader gets only the question.
 */
export class RunLookups implements Lookups {
  readonly #options: RunLookupsOptions;
  /** Questions that are being answered now. */
  readonly #open = new Map<string, Promise<LookupResult>>();
  /** Attempts that the reader is at work for. */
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
    const result = this.#answer(asked, lookupId).finally(() => this.#open.delete(key));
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
      const reason = "The answer was lost. Ask again if you still need it.";
      return begun.repeat ?? finish({ outcome: "failed", reason, pages: [], microUsd: 0 });
    }

    const why = whyNotAsk(question);
    if (why !== null) return refuse(why);
    if (!canLookUp(settings)) return refuse("This repo lists no sites to look at.");

    // One lookup can cost more than is held for it. With several at once, each of them could.
    const attempt = JSON.stringify([chargedTo.runId, chargedTo.attemptId]);
    if (this.#reading.has(attempt)) {
      return refuse("Ask one question at a time. Wait for the answer, and then ask this again.");
    }
    this.#reading.add(attempt);
    try {
      return await finish(await this.#read(question, scope, chargedTo));
    } finally {
      this.#reading.delete(attempt);
    }
  }

  async #read(
    question: string,
    scope: LookupScope,
    chargedTo: Question["chargedTo"],
  ): Promise<LookupResult> {
    const { ledger, reader } = this.#options;
    const id = randomUUID();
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
    // If this fails, the highest cost stays.
    await ledger.end(id, cost).catch((error: unknown) => {
      console.error("Could not save what a lookup cost:", error);
    });
    return { ...reading, microUsd: cost.microUsd };
  }
}
