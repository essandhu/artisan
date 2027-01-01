/**
 * A value as JSON on one line, so that nothing in it can pass for a line of its own. JSON leaves
 * these characters as they are, and some programs and models start a new line at each.
 */
export const toLine = (value: object): string =>
  JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/g,
    (found) => `\\u${found.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
