import { tryRequests } from "./try-requests.ts";

// Spends real tokens, so only a person starts it, and no test does.

const key = process.env["ANTHROPIC_API_KEY"];
if (key) {
  process.exitCode = (await tryRequests(key, console.log)) > 0 ? 1 : 0;
} else {
  console.error("Set ANTHROPIC_API_KEY first. It stays in this program.");
  process.exitCode = 1;
}
