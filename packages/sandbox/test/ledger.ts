import type { Admission, ModelLedger, ModelRequest } from "@artisan/core";

/** Keeps in memory what the proxy measured. */
export class MemoryLedger implements ModelLedger {
  readonly requests = new Map<string, ModelRequest & { end?: Parameters<ModelLedger["end"]>[1] }>();

  /** Requests that were noted as too much for their attempt. */
  readonly refused: number[] = [];
  leftMicroUsd = Infinity;

  start(request: ModelRequest): Promise<Admission> {
    const { leftMicroUsd } = this;
    if (request.maxMicroUsd > leftMicroUsd) {
      return Promise.resolve({ isAllowed: false, reason: "over_limit", leftMicroUsd });
    }
    this.requests.set(request.id, request);
    return Promise.resolve({ isAllowed: true });
  }
  refuse({ maxMicroUsd }: Pick<ModelRequest, "maxMicroUsd">) {
    this.refused.push(maxMicroUsd);
    return Promise.resolve();
  }
  end(id: string, end: Parameters<ModelLedger["end"]>[1]) {
    const request = this.requests.get(id);
    if (!request || request.end) return Promise.reject(new Error(`Cannot end ${id}`));
    request.end = end;
    return Promise.resolve();
  }
}
