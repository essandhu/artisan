import { MAX_TEXT_CHUNK, SecretStream, type AgentEvent, type AttemptOutcome } from "@artisan/core";

/** Some of what an agent wrote, without known kinds of secret. */
export interface WordChunk {
  /** Counts an attempt's chunks from 1. */
  number: number;
  text: string;
}

/** After any other outcome, the agent may have been cut off in the middle of a word. */
const ENDED_BY_ITSELF: AttemptOutcome[] = ["completed", "needs_input"];

/**
 * Turns the pieces of text that one agent reports into chunks to store. Give it every event of the
 * agent from the first one. The same events always give the same chunks with the same numbers, so
 * reading an agent again after a restart neither misses nor repeats any.
 */
export class AgentWords {
  readonly #stream = new SecretStream();
  #number = 0;
  /** Whether an empty line came last. It is stored with what follows it. */
  #hasGap = false;

  /** Returns the chunks that this event completed. They go before the event itself. */
  read(event: AgentEvent): WordChunk[] {
    switch (event.type) {
      case "text":
        return this.#chunks(this.#stream.add(event.text));
      case "action_started":
        return this.#end(false);
      case "finished":
        return this.#end(!ENDED_BY_ITSELF.includes(event.outcome));
      // These can come while the agent is in the middle of a word.
      default:
        return [];
    }
  }

  /** Returns what is left when no more of the agent's events will be read. */
  cutOff(): WordChunk[] {
    return this.#end(true);
  }

  #end(isCutOff: boolean): WordChunk[] {
    const chunks = this.#chunks(this.#stream.end({ isCutOff }));
    this.#hasGap = false;
    return chunks;
  }

  #chunks(text: string): WordChunk[] {
    if (text.trim() === "") {
      this.#hasGap ||= text !== "";
      return [];
    }
    const whole = this.#hasGap ? `\n${text}` : text;
    this.#hasGap = false;
    return split(whole).map((part) => ({ number: ++this.#number, text: part }));
  }
}

/** Cuts after a line or a word where it can. */
function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_TEXT_CHUNK) {
    const most = rest.slice(0, MAX_TEXT_CHUNK);
    const at = [most.lastIndexOf("\n") + 1, most.lastIndexOf(" ") + 1].find((end) => end > 0);
    // Not between the two halves of one character.
    const end = at ?? (most.isWellFormed() ? MAX_TEXT_CHUNK : MAX_TEXT_CHUNK - 1);
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...parts, rest];
}
