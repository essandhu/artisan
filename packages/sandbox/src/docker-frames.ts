const HEADER_BYTES = 5;
/** Kinds are numbered from 1. */
const LAST_KIND = 4;
/** The helper sends at most 64 KB at once, and an error's text can be longer than that. */
const MAX_FRAME_BYTES = 1024 * 1024;

export interface Frame {
  kind: number;
  content: Buffer;
}

/** Reads what docker-helper.ts sends. Stops at anything else, or at a frame that was cut off. */
export async function* readFrames(stream: AsyncIterable<Buffer>): AsyncGenerator<Frame> {
  let waiting: Buffer[] = [];
  let size = 0;
  let needed = HEADER_BYTES;
  for await (const chunk of stream) {
    waiting.push(chunk);
    size += chunk.length;
    if (size < needed) continue;
    let data = Buffer.concat(waiting);
    for (;;) {
      needed = HEADER_BYTES;
      if (data.length < needed) break;
      const kind = data.readUInt8();
      // Docker prints here too, when it could not start the helper.
      if (kind < 1 || kind > LAST_KIND) return;
      const length = data.readUInt32BE(1);
      if (length > MAX_FRAME_BYTES) throw new Error("The sandbox sent a frame that is too long");
      needed += length;
      if (data.length < needed) break;
      yield { kind, content: data.subarray(HEADER_BYTES, needed) };
      data = data.subarray(needed);
    }
    waiting = [data];
    size = data.length;
  }
}
