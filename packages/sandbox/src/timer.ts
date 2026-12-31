/** The longest time a timer can hold, about 24 days. Node runs a longer one at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Uses the global timer, which tests can replace with a fake clock. */
export const limitTimer = (work: () => void, ms: number): NodeJS.Timeout =>
  setTimeout(work, Math.min(ms, MAX_TIMER_MS));
