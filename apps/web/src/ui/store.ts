import { useSyncExternalStore } from "react";

export interface Store<T> {
  get: () => T;
  set: (next: T) => void;
  use: () => T;
  /** Whether something on the page shows it. */
  readonly isShown: boolean;
}

/**
 * Keeps something outside the page that shows it, so that it is still there for someone who looks
 * at another page and comes back. It is only in memory: what someone typed is theirs.
 */
export function createStore<T>(first: T): Store<T> {
  let value = first;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const get = () => value;
  return {
    get,
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
    use: () => useSyncExternalStore(subscribe, get, () => first),
    get isShown() {
      return listeners.size > 0;
    },
  };
}
