import type { OutputChunk, SandboxError } from "@artisan/core";

import { limitTimer } from "./timer.ts";

type Output = Extract<OutputChunk, { kind: "output" }>;
type Exit = Extract<OutputChunk, { kind: "exit" }>;

/** One command in a fake sandbox: what it has written so far, and how it ended. */
export class FakeCommand {
  readonly #written: Output[] = [];
  readonly #abort = new AbortController();
  readonly #timer: NodeJS.Timeout;
  #size = 0;
  #end: Exit | SandboxError | undefined;
  #changed = Promise.withResolvers<undefined>();

  constructor(maxSeconds: number) {
    this.#timer = limitTimer(() => {
      this.end({ kind: "exit", code: null, reason: "timed_out" });
    }, maxSeconds * 1000);
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  write(stream: Output["stream"], data: Uint8Array): void {
    this.signal.throwIfAborted();
    if (data.length === 0) return;
    this.#written.push({ kind: "output", stream, offset: this.#size, data: data.slice() });
    this.#size += data.length;
    this.#notify();
  }

  /** Ends the command, unless it has already ended. */
  end(exit: Exit): void {
    if (this.#end === undefined) this.#finish(exit);
  }

  /** Makes every reader fail from now on, even if the command had already ended. */
  lose(error: SandboxError): void {
    this.#finish(error);
  }

  async *read(afterByte: number): AsyncGenerator<OutputChunk> {
    let next = 0;
    for (;;) {
      // Taken before looking, so that a change made while the reader is busy is not missed.
      const changed = this.#changed.promise;
      for (;;) {
        if (this.#end instanceof Error) throw this.#end;
        const chunk = this.#written[next++];
        if (!chunk) break;
        const skip = Math.max(0, afterByte - chunk.offset);
        if (skip < chunk.data.length) {
          yield { ...chunk, offset: chunk.offset + skip, data: chunk.data.slice(skip) };
        }
      }
      next = this.#written.length;
      if (this.#end) {
        yield this.#end;
        return;
      }
      await changed;
    }
  }

  #finish(end: Exit | SandboxError) {
    this.#end = end;
    clearTimeout(this.#timer);
    this.#abort.abort();
    this.#notify();
  }

  #notify() {
    this.#changed.resolve(undefined);
    this.#changed = Promise.withResolvers();
  }
}
