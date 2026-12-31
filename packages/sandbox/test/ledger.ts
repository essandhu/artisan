import type { ModelLedger, ModelRequest } from "@artisan/core";

/** Keeps in memory what the proxy measured. */
export class MemoryLedger implements ModelLedger {
  readonly requests = new Map<string, ModelRequest & { end?: Parameters<ModelLedger["end"]>[1] }>();

  start(request: ModelRequest) {
    this.requests.set(request.id, request);
    return Promise.resolve();
  }
  end(id: string, end: Parameters<ModelLedger["end"]>[1]) {
    const request = this.requests.get(id);
    if (!request || request.end) return Promise.reject(new Error(`Cannot end ${id}`));
    request.end = end;
    return Promise.resolve();
  }
}
