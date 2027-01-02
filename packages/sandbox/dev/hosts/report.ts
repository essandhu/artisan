import type { Notebook } from "./notebook.ts";

/** What the report reads of a round. */
interface Round {
  secondsToFirstCommand: number;
  secondsToInstall: number;
  secondsToCheck: number;
  /** Included in the seconds to a first command. */
  secondsForNames?: number;
  cpuSeconds: number;
  /** For the whole sandbox, by the service itself. */
  countedCpuSeconds?: number;
  jobSeconds: number;
  listPrice: number;
  snapshots: (Snapshot | { kind: string; refused: string })[];
}
interface Snapshot {
  kind: string;
  secondsToTake: number;
  secondsToFirstCommand: number;
  secondsForNames?: number;
}

/** One line for each thing measured, as a Markdown table. */
export function report(
  title: string,
  notes: Notebook["notes"],
  /** Those that are missing from the notes get a line too. */
  partNames: string[] = [],
): string[] {
  const rounds = Object.entries(notes.parts).flatMap(([name, part]) =>
    name.startsWith("round ") && "result" in part ? [part.result as Round] : [],
  );
  const kinds = new Set(rounds.flatMap(({ snapshots }) => snapshots.map(({ kind }) => kind)));
  const rows: [string, string][] = [
    ["Rounds that passed", String(rounds.length)],
    ["Seconds to a first command", spread(rounds.map((round) => round.secondsToFirstCommand))],
    [
      "Of the seconds to start, for writing host names",
      spread(
        rounds.flatMap(({ secondsForNames }) => secondsForNames ?? []),
        { none: "not needed" },
      ),
    ],
    ["Seconds to install", spread(rounds.map((round) => round.secondsToInstall))],
    ["Seconds to check", spread(rounds.map((round) => round.secondsToCheck))],
    ["Seconds for the whole job", spread(rounds.map((round) => round.jobSeconds))],
    ["CPU seconds for the whole job", spread(rounds.map((round) => round.cpuSeconds))],
    [
      "CPU seconds that the service counted",
      spread(
        rounds.flatMap(({ countedCpuSeconds }) => countedCpuSeconds ?? []),
        { none: "not reported" },
      ),
    ],
    [
      "List price of the whole job, in dollars",
      spread(
        rounds.map((round) => round.listPrice),
        { digits: 5 },
      ),
    ],
    ...[...kinds].flatMap((kind): [string, string][] => {
      const all = rounds.flatMap(({ snapshots }) => snapshots.filter((one) => one.kind === kind));
      const of = all.flatMap((one) => ("refused" in one ? [] : [one]));
      const refusals = all.flatMap((one) => ("refused" in one ? [one.refused] : []));
      const [reason] = refusals;
      const counts = `${String(refusals.length)} of ${String(all.length)} rounds`;
      return [
        ...(reason === undefined
          ? []
          : [[`Snapshot (${kind})`, `REFUSED in ${counts}: ${reason}`] satisfies [string, string]]),
        [`Seconds to take a snapshot (${kind})`, spread(of.map((one) => one.secondsToTake))],
        [
          `Seconds from a snapshot to a first command (${kind})`,
          spread(of.map((one) => one.secondsToFirstCommand)),
        ],
        [
          `Of those seconds, for writing host names (${kind})`,
          spread(
            of.flatMap((one) => one.secondsForNames ?? []),
            { none: "not needed" },
          ),
        ],
      ];
    }),
    ...Object.entries(notes.parts).flatMap(([name, part]): [string, string][] => {
      if ("error" in part) return [[name, `FAILED: ${part.error.replace(/\s+/g, " ")}`]];
      return name.startsWith("round ") ? [] : [[name, JSON.stringify(part.result)]];
    }),
    ...partNames.flatMap((name): [string, string][] =>
      name in notes.parts ? [] : [[name, "not tried"]],
    ),
    [
      "Sandbox hours in all",
      (notes.sandboxes.reduce((sum, { seconds }) => sum + seconds, 0) / 3600).toFixed(2),
    ],
  ];
  return [
    `| ${title} | Measured |`,
    "| --- | --- |",
    ...rows.map(([name, value]) => `| ${name} | ${value.replaceAll("|", "\\|")} |`),
  ];
}

/** The median, and the lowest and highest. */
function spread(values: number[], { digits = 1, none = "nothing measured" } = {}): string {
  const sorted = values.toSorted((a, b) => a - b);
  const low = sorted[Math.floor((sorted.length - 1) / 2)];
  const high = sorted[Math.ceil((sorted.length - 1) / 2)];
  const [first, last] = [sorted[0], sorted.at(-1)];
  if (low === undefined || high === undefined || first === undefined || last === undefined) {
    return none;
  }
  const say = (value: number) => value.toFixed(digits);
  return `${say((low + high) / 2)} (${say(first)} to ${say(last)})`;
}
