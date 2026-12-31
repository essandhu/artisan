// Every pattern matches the secret itself and nothing around it, so that one replacement fits all.
// The text can come from a sandbox and be long, so none may take more than linear time on any
// input: no unlimited repeat may be tried again from each of its own characters.

// Only ASCII spaces, because a check's output is read byte by byte, and a byte of a letter such as
// "à" would otherwise count as one.
const SPACE = String.raw`\t-\r `;
const SPACES = `[${SPACE}]{0,3}`;
/** Programs that print in colour put these around a name, a value or a mark between them. */
const ESCAPE = String.raw`(?:\x1b|\\x1b|\\u001b)\[[0-9;]{0,20}m`;
const COLOR = `(?:${ESCAPE}){0,3}`;
/** What can stand right before a word although it ends in a letter or digit. */
const BREAK = String.raw`(?<=\\[nrt]|%[0-9A-Fa-f]{2}|${ESCAPE})`;
/** Where a word can start. */
const START = String.raw`(?:(?<![\w-])|${BREAK})`;
/** The same, but it may also follow `_` or `-`. Without this, `task-…` would hold an `sk-…`. */
const WORD = `(?:(?<![A-Za-z0-9])|${BREAK})`;
/** Generated keys always have a digit somewhere, and ordinary names seldom do. */
const WITH_DIGIT = String.raw`(?=[\w-]{0,200}\d)`;
/** What stands between a name and its value or the quote before it, as in `"NAME": "value"`. */
const IS = String.raw`\\?["']?${COLOR}${SPACES}${COLOR}(?::=|=>|[:=])${COLOR}${SPACES}${COLOR}\\?`;
const QUOTE = "[\"'`]";
/** One character of a value. */
const VALUE_CHAR = String.raw`[^${SPACE}"'\`\\\x1b<]`;
/** `$TOKEN`, `<token>`, `%TOKEN%`, `YOUR_TOKEN` and `{{ token }}` only say where a secret goes. */
const NOT_A_PLACEHOLDER = String.raw`(?![$<]|\{\{|%[A-Za-z_]\w{0,60}%(?![\w%])|YOUR_|your[-_])`;
const KEY_WORDS = String.raw`[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`;

const anyCase = (word: string) =>
  word.replace(/[a-z]/g, (letter) => `[${letter.toUpperCase()}${letter}]`);
const PASSWORD_NAME = anyCase("(?:password|passwd|passphrase|pwd|[_-]pass)");
const KEY_NAME = anyCase(
  "(?:(?:api|access|account|auth|encryption|private|secret|signing)[ _-]?key|credentials?|secret|token)",
);
/** As in `TOKEN2` or `SECRET_KEY_BASE`, but not words that make it a name for something else. */
const MORE_NAME = String.raw`\d{0,3}(?:_(?!${anyCase("(?:name|id|count|type|url|path|file|field|limit)")})[A-Za-z0-9]{1,20}){0,2}`;
/** `readToken(…)`, `tokens[i]`, `process.env.TOKEN` and `./token.ts` only refer to a value. */
const NOT_CODE = String.raw`(?![A-Za-z_][\w.]{0,100}(?:\(|\[\w+\])|(?:process|import|config|env|options|props|req|secrets|this)\.|\.{1,2}/)`;
/** The start of a value has a digit, which most ordinary words after a name do not. */
const LOOKS_SECRET = String.raw`${NOT_A_PLACEHOLDER}${NOT_CODE}(?=${VALUE_CHAR}{0,200}\d)`;
const NAMED_VALUE = `${LOOKS_SECRET}${VALUE_CHAR}{8,}`;
/** After a name and a quote, everything up to the next quote, so that no second word is left. */
const QUOTED_VALUE = String.raw`${LOOKS_SECRET}(?=${VALUE_CHAR}{4})[^"'\`\\\x1b\r\n]{8,}`;
/** `PWD=/home/me` is a folder. */
const NOT_A_FOLDER = String.raw`(?!/)`;
/** Counts of tokens are common, and are not secrets. */
const NOT_A_NUMBER = String.raw`(?![\d.,]{1,40}(?:[^\w.,]|$))`;
/** As in `docker run -u 1000:1000`. */
const NOT_A_GROUP = String.raw`(?!\d{1,6}(?:\W|$))`;
/** As in `host:3000,` and `ssh://git:22@host`. A tag such as `image:22@sha256:…` is no secret either. */
const NOT_A_PORT = String.raw`(?!\d{1,5}[,;)@])`;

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
  `${START}sk-[A-Za-z0-9]{32,}`,
  `${WORD}hf_[A-Za-z0-9]{30,}`,
  // Clouds and services.
  `(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])`,
  String.raw`AIza[\w-]{35}`,
  String.raw`ya29\.[\w-]{20,}`,
  String.raw`GOCSPX-[\w-]{20,}`,
  String.raw`xox[abeprs]-[\w-]{10,}`,
  String.raw`${WORD}xapp-${WITH_DIGIT}[\w-]{20,}`,
  String.raw`(?<=hooks\.slack\.com/services/)[\w/]{20,}`,
  `${WORD}[rs]k_(?:live|test)_[A-Za-z0-9]{16,}`,
  `${WORD}whsec_[A-Za-z0-9+/=]{20,}`,
  String.raw`${WORD}SG\.${WITH_DIGIT}[\w-]{16,}\.[\w-]{16,}`,
  `${WORD}npm_[A-Za-z0-9]{36,}`,
  String.raw`${WORD}pypi-[\w-]{50,}`,
  `${WORD}vc[a-z]_[A-Za-z0-9]{24,}`,
  `${WORD}e2b_[A-Za-z0-9]{32,}`,
  // Any service: signed tokens, passwords in a URL, and values that a name or header gives away.
  String.raw`${START}eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]*`,
  String.raw`(?<=://[^${SPACE}/@:"'<>]{0,200}:)${NOT_A_PLACEHOLDER}${NOT_A_PORT}[^${SPACE}/"'<>]{1,500}(?=@(?!sha\d{3}:))`,
  String.raw`(?<=${anyCase("authorization")}${IS}${QUOTE}?(?:[Bb]asic|[Bb]earer|[Tt]oken)[${SPACE}]{1,3}${COLOR})${NOT_A_PLACEHOLDER}(?=${VALUE_CHAR}{0,200}[A-Z\d=])${VALUE_CHAR}{8,}`,
  // With any other word before it, or none.
  String.raw`(?<=${anyCase("authorization")}${IS}${QUOTE}?(?:[\w-]{1,40}[${SPACE}]{1,3})?${COLOR})${NAMED_VALUE}`,
  String.raw`(?<=[Bb]earer[${SPACE}]{1,3}${COLOR})(?=[\w.~+/-]{0,200}\d)[\w.~+/=-]{20,}`,
  `(?<=[Xx]-[Aa][Pp][Ii]-[Kk]ey${IS}${QUOTE}?)${NOT_A_PLACEHOLDER}${VALUE_CHAR}{16,}`,
  `(?<=${PASSWORD_NAME}${MORE_NAME}${IS}${QUOTE})${QUOTED_VALUE}`,
  `(?<=${PASSWORD_NAME}${MORE_NAME}${IS})${NOT_A_FOLDER}${NAMED_VALUE}`,
  `(?<=${KEY_NAME}${MORE_NAME}${IS}${QUOTE})${NOT_A_NUMBER}${QUOTED_VALUE}`,
  `(?<=${KEY_NAME}${MORE_NAME}${IS})${NOT_A_NUMBER}${NAMED_VALUE}`,
  // The same in XML, in a command's options, in `.netrc` and in cookies.
  `(?<=<${PASSWORD_NAME}>)${NAMED_VALUE}`,
  `(?<=<${KEY_NAME}>)${NOT_A_NUMBER}${NAMED_VALUE}`,
  `(?<=--[A-Za-z-]{0,30}${PASSWORD_NAME}[${SPACE}]{1,3}${QUOTE}?)${NAMED_VALUE}`,
  `(?<=--[A-Za-z-]{0,30}${KEY_NAME}[${SPACE}]{1,3}${QUOTE}?)${NOT_A_NUMBER}${NAMED_VALUE}`,
  `(?<=[${SPACE}](?:-u|--user)[${SPACE}=]{1,3}${QUOTE}?[^${SPACE}"':/]{1,100}:)${NOT_A_GROUP}${LOOKS_SECRET}${VALUE_CHAR}{4,}`,
  `(?<=login[${SPACE}]{1,3}${VALUE_CHAR}{1,100}[${SPACE}]{1,3}password[${SPACE}]{1,3})${LOOKS_SECRET}${VALUE_CHAR}{4,}`,
  String.raw`(?<=${anyCase("cookie")}${IS}${QUOTE}?)(?=[\w.-]{1,60}=)(?=[^"'\`\\\x1b\r\n]{0,2000}=${VALUE_CHAR}{8})[^"'\`\\\x1b\r\n]{8,}`,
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
 * It cannot recognise a secret with no known shape, such as a password in a sentence. Decision 12
 * lists what it misses, and what it removes by mistake. Text must be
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
  if (Array.isArray(value)) {
    // Lists of variables and headers can hold pairs, such as `["Authorization", "Bearer …"]`.
    const [first] = value as unknown[];
    const isPair = value.length === 2 && typeof first === "string";
    return value.map((item, i) => {
      const cleaned = removeSecretsFromJson(item, name);
      return isPair && i === 1 ? removeSecretsFromJson(cleaned, first) : cleaned;
    });
  }
  if (typeof value !== "object" || value === null) return value;
  const fields = new Map(Object.entries(value));
  const label: unknown = fields.get("name") ?? fields.get("key");
  return Object.fromEntries(
    [...fields].map(([key, item]) => {
      // As in `{ name: "API_TOKEN", value: "…" }`.
      const itsName = key === "value" && typeof label === "string" ? label : key;
      return [removeSecrets(key), removeSecretsFromJson(item, itsName)];
    }),
  );
}
