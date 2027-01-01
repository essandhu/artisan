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
  /** Only for one that the harness makes itself. It may use another model than the attempt's. */
  isLookup?: true;
}

export type Admission =
  | { isAllowed: true }
  | {
      isAllowed: false;
      /**
       * `other_model` is one that the attempt was not given. `ended` means that the attempt is over.
       * `over_limit` means that the attempt has too little left, and `wait` that it may have enough
       * once the requests under way have ended, because those cost less than the most they could.
       */
      reason: "other_model" | "ended" | "over_limit" | "wait";
      /** What the attempt has not spent. Requests under way may still use some of it. */
      leftMicroUsd: number;
    };

/**
 * Keeps what requests to a model cost, as measured outside the sandbox. A request that never ends,
 * because the harness was killed, goes on counting as the most it could cost.
 */
export interface ModelLedger {
  /**
   * Saves a request if the most it could cost fits in what its attempt has left. Only if this
   * allows it may the request be sent, so an attempt cannot spend more than its limit.
   */
  start(request: ModelRequest): Promise<Admission>;
  /** Notes that a request did not fit, so that its attempt is stopped. */
  refuse(request: Pick<ModelRequest, "chargedTo" | "maxMicroUsd">): Promise<void>;
  /** `tokens` is left out when they are not known, and the cost is then the most it could be. */
  end(id: string, cost: { microUsd: number; tokens?: TokenCounts }): Promise<void>;
}

const inDollars = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(4)}`;

/** The answer to a request that does not fit. An agent's runner recognises it by these words. */
export const limitRefusal = (maxMicroUsd: number, leftMicroUsd: number): string =>
  `This request could cost up to ${inDollars(maxMicroUsd)}, and the attempt has ${inDollars(leftMicroUsd)} left`;

export const isLimitRefusal = (text: string): boolean =>
  /This request could cost up to \$[\d.]+, and the attempt has \$[\d.-]+ left/.test(text);
