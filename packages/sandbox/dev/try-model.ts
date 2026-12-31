import { anthropicFrom } from "../src/index.ts";
import { tryRequests } from "./try-requests.ts";

// Spends real tokens, so only a person starts it, and no test does.

const credential = anthropicFrom(process.env);
try {
  // Asks for a token now, so that a missing sign-in is said once and not for every request.
  if (typeof credential.value === "function") await credential.value();
  console.log(credential.scheme ? "Using the sign-in with the ant CLI." : "Using an API key.");
  process.exitCode = (await tryRequests(credential, console.log)) > 0 ? 1 : 0;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error("Or set ANTHROPIC_API_KEY. Either stays in this program.");
  process.exitCode = 1;
}
