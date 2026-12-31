import { MAX_TEXT_CHUNK, type AgentEvent } from "@artisan/core";
import { expect, it } from "vitest";

import { AgentWords } from "../src/agent-words.ts";

const texts = (...pieces: string[]) => {
  const words = new AgentWords();
  const end: AgentEvent = { seq: 1, type: "finished", outcome: "completed" };
  return [...pieces.map((text): AgentEvent => ({ seq: 1, type: "text", text })), end]
    .flatMap((event) => words.read(event))
    .map(({ number, text }, i) => {
      expect(number).toBe(i + 1);
      return text;
    });
};

it("keeps chunks short, and cuts after a line or a word where it can", () => {
  const line = `${"word ".repeat(300).trim()}\n`;
  expect(texts(line.repeat(3))).toEqual([line, line, line]);
  const long = "word ".repeat(1000);
  const chunks = texts(long);
  expect(chunks.join("")).toBe(long);
  expect(chunks.every((text) => text.length <= MAX_TEXT_CHUNK && text.endsWith(" "))).toBe(true);
  const faces = `a${"\u{1F600}".repeat(3000)}`;
  expect(texts(faces).every((text) => text.isWellFormed())).toBe(true);
  expect(texts(faces).join("")).toBe(faces);
});

it("puts an empty line with what follows it, and stores none by itself", () => {
  expect(texts("One\n", "\n", "\n", "Two\n", "\n")).toEqual(["One\n", "\nTwo\n"]);
});
