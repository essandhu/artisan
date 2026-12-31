// Every pattern matches the secret itself and nothing around it, so that one replacement fits all.
// The text can come from a sandbox and be long, so none may take more than linear time on any
// input: no unlimited repeat may be tried again from each of its own characters.

/** Where a word can start, also right after an escape such as `\n` or `%3D`. */
const START = String.raw`(?:(?<![\w-])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))`;
/** The same, but it may also follow `_` or `-`. Without this, `task-…` would hold an `sk-…`. */
const WORD = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))`;
/** Generated keys always have a digit somewhere, and ordinary names seldom do. */
const WITH_DIGIT = String.raw`(?=[\w-]{0,200}\d)`;
/** What stands between a name and its value, as in `NAME=value` or `"NAME": "value"`. */
const IS = String.raw`\\?["']?\s{0,3}[:=]\s{0,3}\\?["']?`;
const KEY_WORDS = String.raw`[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`;

const anyCase = (word: string) =>
  word.replace(/[a-z]/g, (letter) => `[${letter.toUpperCase()}${letter}]`);
const PASSWORD_NAME = anyCase("(?:password|passwd)");
const KEY_NAME = anyCase("(?:(?:api|access|secret|private)[_-]?key|secret|token)");
/** As in `SECRET_KEY_BASE`, but not words that make it a name for something else. */
const MORE_NAME = `(?:_(?!${anyCase("(?:name|id|count|type|url|path|file|limit)")})[A-Za-z0-9]{1,20}){0,2}`;
/** With a digit, and not code that only refers to a value. */
const VALUE = String.raw`(?=[^\s"'\\]{0,200}\d)(?![\w.]{1,100}\(|process\.env)[^\s"'\\$][^\s"'\\]{7,}`;
/** Counts of tokens are common, and are not secrets. */
const NOT_A_NUMBER = String.raw`(?![\d.,]{1,40}(?:[^\w.,]|$))`;

const PATTERNS = [
  // Private keys. One that was cut off has no end, so whatever looks like key data goes too.
  String.raw`-----BEGIN ${KEY_WORDS}(?:(?:[^-]|-(?!----(?:BEGIN|END) ))*-----END ${KEY_WORDS}|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)`,
  // GitHub and GitLab.
  String.raw`${WORD}ghs_${WITH_DIGIT}[\w.-]{36,}`,
  String.raw`gh[oprsu]_[A-Za-z0-9]{36,}`,
  String.raw`github_pat_\w{22,}`,
  String.raw`glpat-[\w-]{20,}`,
  // Models.
  String.raw`${WORD}sk-(?:ant|proj|svcacct|admin|or)-${WITH_DIGIT}[\w-]{20,}`,
  String.raw`${START}sk-[A-Za-z0-9]{32,}`,
  String.raw`${WORD}hf_[A-Za-z0-9]{30,}`,
  // Clouds and services.
  String.raw`(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])`,
  String.raw`AIza[\w-]{35}`,
  String.raw`ya29\.[\w-]{20,}`,
  String.raw`GOCSPX-[\w-]{20,}`,
  String.raw`xox[abeprs]-[\w-]{10,}`,
  String.raw`${WORD}xapp-${WITH_DIGIT}[\w-]{20,}`,
  String.raw`(?<=hooks\.slack\.com/services/)[\w/]{20,}`,
  String.raw`${WORD}[rs]k_(?:live|test)_[A-Za-z0-9]{16,}`,
  String.raw`${WORD}whsec_[A-Za-z0-9+/=]{20,}`,
  String.raw`${WORD}SG\.${WITH_DIGIT}[\w-]{16,}\.[\w-]{16,}`,
  String.raw`${WORD}npm_[A-Za-z0-9]{36,}`,
  String.raw`${WORD}pypi-[\w-]{50,}`,
  String.raw`${WORD}vc[a-z]_[A-Za-z0-9]{24,}`,
  String.raw`${WORD}e2b_[A-Za-z0-9]{32,}`,
  // Any service: signed tokens, passwords in a URL, and values that a name or header gives away.
  String.raw`${START}eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]*`,
  String.raw`(?<=://[^\s/@:"'<>]{0,200}:)[^\s/"'<>]{1,500}(?=@)`,
  String.raw`(?<=(?:[Aa]uthorization|AUTHORIZATION)${IS}(?:[Bb]asic|[Bb]earer|[Tt]oken)\s{1,3})[^\s"'\\]{8,}`,
  String.raw`(?<=[Bb]earer\s{1,3})(?=[\w.~+/-]{0,200}\d)[\w.~+/=-]{20,}`,
  String.raw`(?<=[Xx]-[Aa][Pp][Ii]-[Kk]ey${IS})[^\s"'\\]{16,}`,
  `(?<=${PASSWORD_NAME}${MORE_NAME}${IS})${VALUE}`,
  `(?<=${KEY_NAME}${MORE_NAME}${IS})${NOT_A_NUMBER}${VALUE}`,
];
const SECRET = new RegExp(PATTERNS.join("|"), "g");

/** Never longer than the secret, so that a text within its length limit stays within it. */
const inPlaceOf = (secret: string) =>
  secret.length >= REMOVED.length ? REMOVED : "***".slice(0, secret.length);
const REMOVED = "[removed]";

/**
 * Replaces everything that has the shape of a known kind of secret. Call it on anything a person,
 * an agent or a repo wrote, before it is stored: events, briefs and DBOS's steps are kept for good.
 *
 * It cannot recognise a secret with no known shape, such as a password in a sentence. Text must be
 * whole when it gets here, because half of a secret no longer looks like one.
 *
 * `keepLast` keeps only that many characters from the end, without leaving part of a secret there.
 */
export function removeSecrets(text: string, keepLast = Infinity): string {
  let from = Math.max(0, text.length - keepLast);
  let kept = "";
  for (const { 0: secret, index } of text.matchAll(SECRET)) {
    const end = index + secret.length;
    if (end <= from) continue;
    // What was cut in half goes completely.
    if (index >= from) kept += text.slice(from, index) + inPlaceOf(secret);
    from = end;
  }
  return kept + text.slice(from);
}

/** A mark left where a secret was does not count as one. */
export const hasSecret = (text: string): boolean => removeSecrets(text) !== text;

/**
 * The same for every text in a JSON value, including the names of its fields. A name such as
 * `password` can give away the text in its field, and then all of that goes.
 */
export function removeSecretsFromJson(value: unknown, name = ""): unknown {
  if (typeof value === "string") {
    const cleaned = removeSecrets(value);
    const isGivenAway = removeSecrets(`${name}=${value}`) !== removeSecrets(`${name}=`) + cleaned;
    return isGivenAway ? inPlaceOf(value) : cleaned;
  }
  if (Array.isArray(value)) return value.map((item) => removeSecretsFromJson(item, name));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      removeSecrets(key),
      removeSecretsFromJson(item, key),
    ]),
  );
}
