import { expect, it } from "vitest";

import { readFrames } from "../src/docker-frames.ts";

async function* send(...parts: Buffer[]) {
  for (const part of parts) yield await Promise.resolve(part);
}
const frame = (kind: number, text: string) => {
  const header = Buffer.from([kind, 0, 0, 0, text.length]);
  return Buffer.concat([header, Buffer.from(text)]);
};
async function read(...parts: Buffer[]) {
  const frames = [];
  for await (const { kind, content } of readFrames(send(...parts))) {
    frames.push([kind, content.toString()]);
  }
  return frames;
}

it("reads frames however they were cut up, and leaves out one that was cut off", async () => {
  const all = Buffer.concat([frame(1, "one"), frame(2, ""), frame(3, "three"), frame(1, "x")]);
  const expected = [
    [1, "one"],
    [2, ""],
    [3, "three"],
  ];
  const sent = all.subarray(0, -1);
  expect(await read(sent)).toEqual(expected);
  expect(await read(...Array.from(sent, (byte) => Buffer.from([byte])))).toEqual(expected);
});

it("refuses a frame that says it is huge as soon as its header arrives", async () => {
  await expect(read(Buffer.from([1, 0xff, 0xff, 0xff, 0xff]))).rejects.toThrow("too long");
});

it("stops at something that is not a frame, such as an error from Docker itself", async () => {
  expect(await read(frame(1, "one"), Buffer.from("OCI runtime exec failed"))).toEqual([[1, "one"]]);
});
