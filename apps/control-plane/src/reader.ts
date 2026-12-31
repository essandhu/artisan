import { setTimeout as delay } from "node:timers/promises";

/** Reads a stream one item at a time, without losing an item when the caller stops waiting. */
export class Reader<T> {
  readonly #iterator: AsyncIterator<T>;
  #pending: Promise<IteratorResult<T>> | undefined;

  constructor(stream: AsyncIterable<T>) {
    this.#iterator = stream[Symbol.asyncIterator]();
  }

  /** Returns nothing if `ms` pass first. The next call then waits for the same item. */
  async next(ms: number): Promise<IteratorResult<T> | undefined> {
    this.#pending ??= this.#iterator.next();
    const cancel = new AbortController();
    const timeUp = delay(Math.max(0, ms), undefined, { signal: cancel.signal }).catch(
      () => undefined,
    );
    try {
      const item = await Promise.race([this.#pending, timeUp]);
      if (item) this.#pending = undefined;
      return item;
    } finally {
      cancel.abort();
    }
  }

  /** Stops reading. It does not wait, because a stream may answer only at its next item. */
  close(): void {
    this.#pending?.catch(() => undefined);
    void this.#iterator.return?.().catch(() => undefined);
  }
}
