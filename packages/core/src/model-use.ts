import type { TokenCounts } from "./values.ts";

/** Which attempt pays for the use of a credential. */
export interface ChargedTo {
  runId: string;
  attemptId: string;
}

/** A request to a model that is about to be sent. */
export interface ModelRequest {
  id: string;
  chargedTo: ChargedTo;
  model: string;
  /** The most it could cost. */
  maxMicroUsd: number;
}

/**
 * Keeps what requests to a model cost, as measured outside the sandbox. A request that never ends,
 * because the harness was killed, goes on counting as the most it could cost.
 */
export interface ModelLedger {
  /** Returns once it is saved. Only then may the request be sent. */
  start(request: ModelRequest): Promise<void>;
  /** `tokens` is left out when they are not known, and the cost is then the most it could be. */
  end(id: string, cost: { microUsd: number; tokens?: TokenCounts }): Promise<void>;
}
