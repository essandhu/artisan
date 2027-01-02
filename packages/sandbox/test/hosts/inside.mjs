// Stands in for `curl` and `fetch` inside a pretend sandbox, which has no network. It leaves each
// request as a file, and the pretend host answers it from outside, where its firewall is.
/* global Response */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers/promises";

async function send(request) {
  const file = `/outside/${randomUUID()}`;
  writeFileSync(`${file}.new`, JSON.stringify(request));
  renameSync(`${file}.new`, `${file}.request`);
  while (!existsSync(`${file}.answer`)) await setTimeout(20);
  const answer = JSON.parse(readFileSync(`${file}.answer`, "utf8"));
  if (answer.status === 0) throw new Error("Connection refused");
  return answer;
}

globalThis.fetch = async (url, { method = "GET", headers = {}, body } = {}) => {
  const { status, text } = await send({ url, method, headers, body });
  return new Response(text, { status });
};

if (process.argv[2] === "curl") {
  const args = process.argv.slice(3);
  const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const [name, value] = (after("-H") ?? "").split(": ");
  const body = after("-d");
  try {
    const { status, text } = await send({
      url: args.at(-1),
      method: body === undefined ? "GET" : "POST",
      resolvedTo: after("--resolve")?.split(":").at(-1),
      headers: name ? { [name]: value } : {},
      body,
    });
    process.stdout.write(after("-o") ? String(status) : `${text}\n${status}`);
  } catch (error) {
    process.stdout.write("000");
    process.stderr.write(error.message);
    process.exitCode = 7;
  }
}
