// A process of its own, which the trial ends in the middle to see what happens to a command.
import type { TrialHost } from "./host.ts";

const [hostModule = "", action, sandboxId = "", given = ""] = process.argv.slice(2);
const say = (said: object) => {
  process.stdout.write(`${JSON.stringify(said)}\n`);
};
const onOutput = (text: string) => {
  say({ text });
};
try {
  const { openHost } = (await import(hostModule)) as { openHost: () => TrialHost };
  const host = openHost();
  if (action === "start") {
    say({ id: await host.start(sandboxId, given, onOutput) });
    // Goes on listening until the trial ends this process.
    setInterval(() => undefined, 1000);
  } else {
    say({ code: await host.follow(sandboxId, given, onOutput) });
  }
} catch (error) {
  say({ error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
