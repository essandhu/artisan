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
/** One character of a value. A quote inside a word belongs to it, and so does `<` unless a tag starts. */
const VALUE_CHAR = String.raw`(?:[^${SPACE}"'\`\\\x1b<]|(?<!${ESCAPE})(?<=[^${SPACE}=:,;(\[{"'\`\\])(?:["'\`](?=[A-Za-z0-9])|<(?!/|[A-Za-z][\w-]{0,30}[>${SPACE}/])))`;
/** `$TOKEN`, `<token>`, `%TOKEN%`, `YOUR_TOKEN` and `{{ token }}` only say where a secret goes. */
const NOT_A_PLACEHOLDER = String.raw`(?![$<]|\{\{|%[A-Za-z_]\w{0,60}%(?![\w%])|YOUR_|your[-_])`;
const KEY_WORDS = String.raw`[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`;

const anyCase = (word: string) =>
  word.replace(/[a-z]/g, (letter) => `[${letter.toUpperCase()}${letter}]`);
const PASSWORD_NAME = anyCase("(?:password|passwd|passphrase|pwd|[_-]pass)");
/** As in `STRIPE_KEY` and `GITHUB_PAT`. In lower case these are mostly names for something else. */
const VARIABLE_NAME = "(?<!CACHE|FOREIGN|IDEMPOTENCY|PARTITION|PRIMARY|PUBLIC|SORT)_KEY|_PAT";
const KEY_NAME = `(?:${anyCase(
  "(?:api|access|account|auth|encryption|private|secret|signing)[ _-]?key|credentials?|secret|token",
)}|${VARIABLE_NAME})`;
/** As in `TOKEN2` or `SECRET_KEY_BASE`, but not words that make it a name for something else. */
const MORE_NAME = String.raw`\d{0,3}(?:_(?!${anyCase("(?:name|id|count|type|url|path|file|field|limit)")})[A-Za-z0-9]{1,20}){0,2}`;
/**
 * `readToken(…)`, `tokens[i]`, `process.env.TOKEN` and `./token.ts` only refer to a value. Right
 * after a quote they are the value itself.
 */
const NOT_CODE = String.raw`(?!(?<!${QUOTE})(?:[A-Za-z_][\w.]{0,100}(?:\(|\[\w+\])|(?:process|import|config|env|options|props|req|secrets|this)\.|\.{1,2}/))`;
/** The start of a value has a digit, which most ordinary words after a name do not. */
const LOOKS_SECRET = String.raw`${NOT_A_PLACEHOLDER}(?=${VALUE_CHAR}{0,200}\d)`;
const NAMED_VALUE = `${NOT_CODE}${LOOKS_SECRET}${VALUE_CHAR}{8,}`;
/** After a name and a quote, everything up to the next quote, so that no second word is left. */
const QUOTED_VALUE = String.raw`${LOOKS_SECRET}(?=${VALUE_CHAR}{4})[^"'\`\\\x1b\r\n]{8,}`;
/** `PWD=/home/me` is a folder, but `DB_PASSWORD=/…` and `Uid=me;Pwd=/…` are not. */
const NOT_A_FOLDER = `(?!/(?<=(?<![\\w;-])(?:(?:OLD)?PWD|pwd)${IS}${QUOTE}?/))`;
/** Counts of tokens are common, and are not secrets. */
const NOT_A_NUMBER = String.raw`(?![\d.,]{1,40}(?:[^\w.,]|$))`;
/** As in `docker run -u 1000:1000`. */
const NOT_A_GROUP = String.raw`(?!\d{1,6}(?:\W|$))`;
/** As in `host:3000,` and `ssh://git:22@host`. A tag such as `image:22@sha256:…` is no secret either. */
const NOT_A_PORT = String.raw`(?!\d{1,5}[,;)@])`;
const COOKIE_CHAR = `(?!;)${VALUE_CHAR}`;
/** One cookie, up to the next, so that a sentence after the last one stays. */
const COOKIE = String.raw`[\w.-]{1,60}=(?:${COOKIE_CHAR})*(?:;[${SPACE}]{0,3}(?=[\w.-]{1,60}=))?`;
/** A user and password in base64, as registries keep them. Not every one has a digit. */
const BASE64 = String.raw`(?=[a-z+/]{0,200}[A-Z\d=])(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?`;

/**
 * Keys that start in a way of their own, by what comes after that. Most are from the rules of
 * gitleaks, a scanner that is kept up to date. These are looser about length, because services
 * change it.
 */
const PREFIXED = [
  // An unbroken run of letters and digits, which no ordinary name with such a start has.
  String.raw`(?:${[
    ...["gsk_", "xai-", "pplx-", "nvapi-", "r8_", "api_org_", "ico-", "fw_"],
    ...["do[opr]_v1_", "shp(?:at|ca|pa|ss)_", "sbp_", "lin_(?:api|oauth)_", "ntn_", "dapi"],
    ...["glsa_", String.raw`dp\.(?:audit|ct|pt|sa|scim|st)\.`, "pul-", "rubygems_"],
    ...["sntryu_", "shippo_(?:live|test)_", "rdme_", "pnu_", "sgp_(?:local_|[A-Fa-f0-9]{16}_)?"],
    ...["AGE-SECRET-KEY-1", "AKCp", "cmVmd", "EZ[AT]K", "CLOJARS_"],
    ...["EAA[ACM]", "xkeysib-", "p8e-", "4b1d"],
  ].join("|")})[A-Za-z0-9]{28,}[\w+/=-]*`,
  // The rest may have marks in between.
  String.raw`(?:glc_|sntrys_|ops_eyJ|ABSK|eyJrIjoi)[\w+/=-]{32,}`,
  String.raw`FLWSECK(?:_TEST)?-[A-Za-z0-9]{12,}(?:-X)?`,
  String.raw`fio-u-[\w=-]{40,}`,
  String.raw`s\.(?=[a-z]{0,23}\d)[A-Za-z0-9]{24}(?![A-Za-z0-9])`,
  String.raw`SK[A-Fa-f0-9]{32}(?![A-Za-z0-9])`,
  String.raw`\d{15,16}(?:\||%7C)[\w-]{27,}`,
  String.raw`EAAA[\w-]{22,}`,
  String.raw`gl(?:agent|cbt|dt|ffct|ft|imt|oas|pat|ptt|rt|soat)-[\w-]{20,}(?:\.[a-z0-9]{9})?`,
  String.raw`GR1348941[\w-]{20,}`,
  String.raw`dckr_[op]at_[\w-]{20,}`,
  String.raw`sb_secret_[\w-]{20,}`,
  String.raw`hv[bsr]\.[\w-]{24,}`,
  String.raw`pscale_(?:oauth|pw|tkn)_[\w=.-]{30,}`,
  String.raw`(?:sq0(?:atp|csp)|tk-us|HRKU)-[\w-]{22,}`,
  String.raw`(?:fo1|fm1[ar]|fm2)_[\w+/=-]{40,}`,
  String.raw`AT[AC]TT3[\w=-]{40,}`,
  String.raw`duffel_(?:live|test)_[\w=-]{40,}`,
  String.raw`PMAK-[a-f0-9]{24}-[a-f0-9]{34}`,
  String.raw`API-[A-Z0-9]{26}(?![A-Z0-9])`,
  String.raw`LTAI[A-Za-z0-9]{16,}`,
  String.raw`A3-[A-Z0-9]{6}-[A-Z0-9-]{27,}`,
  String.raw`sm_[aps]at_[A-Za-z0-9]{16}`,
  String.raw`pat[A-Za-z0-9]{14}\.[a-f0-9]{64}`,
  String.raw`[ps]at\.[\w-]{22}\.[a-z0-9A-Z]{24}\.[a-zA-Z0-9]{20}`,
  String.raw`dt0c01\.[A-Za-z0-9]{24}\.[A-Za-z0-9]{64}`,
  String.raw`[A-Za-z0-9]{14}\.atlasv1\.[\w=-]{60,}`,
  String.raw`v1\.0-[a-f0-9]{24}-[a-f0-9]{146}`,
  String.raw`s-s4t2(?:af|ud)-[a-f0-9]{64}`,
  String.raw`[A-Za-z0-9]{6}_[A-Za-z0-9]{29}_mmk`,
  String.raw`sha256~[\w-]{43}`,
  String.raw`bedrock-api-key-[\w+/=-]{28,}`,
  // Azure and Telegram.
  String.raw`[\w.~]{3}\dQ~[\w.~-]{31,}`,
  String.raw`\d{8,10}:AA[\w-]{32,}`,
];

const PATTERNS = [
  // Private keys. One that was cut off has no end, so whatever looks like key data goes too.
  String.raw`-----BEGIN ${KEY_WORDS}(?:(?:[^-]|-(?!----(?:BEGIN|END) ))*-----END ${KEY_WORDS}|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)`,
  // GitHub.
  String.raw`${WORD}ghs_${WITH_DIGIT}[\w.-]{36,}`,
  String.raw`gh[oprsu]_[A-Za-z0-9]{36,}`,
  String.raw`github_pat_\w{22,}`,
  // Models.
  String.raw`${WORD}sk-(?:ant|proj|svcacct|admin|or)-${WITH_DIGIT}[\w-]{20,}`,
  `${START}sk-[A-Za-z0-9]{32,}`,
  `${WORD}hf_[A-Za-z0-9]{30,}`,
  // Clouds and services.
  `(?<![A-Z0-9])(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Z0-9])`,
  String.raw`AIza[\w-]{35}`,
  String.raw`ya29\.[\w-]{20,}`,
  String.raw`GOCSPX-[\w-]{20,}`,
  String.raw`xox[abeoprs]-[\w-]{10,}`,
  String.raw`${WORD}xapp-${WITH_DIGIT}[\w-]{20,}`,
  String.raw`(?<=hooks\.slack\.com/(?:services|triggers|workflows)/)[\w/+]{20,}`,
  String.raw`(?<=\.webhook\.office\.com/webhookb2/)[\w@/-]{20,}`,
  `${WORD}[rs]k_(?:live|prod|test)_[A-Za-z0-9]{10,}`,
  `${WORD}whsec_[A-Za-z0-9+/=]{20,}`,
  String.raw`${WORD}SG\.${WITH_DIGIT}[\w-]{16,}\.[\w-]{16,}`,
  `${WORD}npm_[A-Za-z0-9]{36,}`,
  String.raw`${WORD}pypi-[\w-]{50,}`,
  `${WORD}vc[a-z]_[A-Za-z0-9]{24,}`,
  `${WORD}e2b_[A-Za-z0-9]{32,}`,
  `${WORD}(?:${PREFIXED.join("|")})`,
  // Any service: signed tokens, passwords in a URL, and values that a name or header gives away.
  String.raw`${START}eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]*`,
  String.raw`(?<=://[^${SPACE}/@:"'<>]{0,200}:)${NOT_A_PLACEHOLDER}${NOT_A_PORT}[^${SPACE}/"'<>]{1,500}(?=@(?!sha\d{3}:))`,
  String.raw`(?<=${anyCase("authorization")}${IS}${QUOTE}?(?:[Bb]asic|[Bb]earer|[Tt]oken)[${SPACE}]{1,3}${COLOR})${NOT_A_PLACEHOLDER}(?=${VALUE_CHAR}{0,200}[A-Z\d=])${VALUE_CHAR}{8,}`,
  // With any other word before it, or none.
  String.raw`(?<=${anyCase("authorization")}${IS}${QUOTE}?(?:[\w-]{1,40}[${SPACE}]{1,3})?${COLOR})${NAMED_VALUE}`,
  String.raw`(?<=[Bb]earer[${SPACE}]{1,3}${COLOR})(?=[\w.~+/-]{0,200}\d)[\w.~+/=-]{20,}`,
  `(?<=[Xx]-[Aa][Pp][Ii]-[Kk]ey${IS}${QUOTE}?)${NOT_A_PLACEHOLDER}${VALUE_CHAR}{16,}`,
  `(?<=${PASSWORD_NAME}${MORE_NAME}${IS}${QUOTE})${NOT_A_FOLDER}${QUOTED_VALUE}`,
  `(?<=${PASSWORD_NAME}${MORE_NAME}${IS})${NOT_A_FOLDER}${NAMED_VALUE}`,
  `(?<=${KEY_NAME}${MORE_NAME}${IS}${QUOTE})${NOT_A_NUMBER}${QUOTED_VALUE}`,
  `(?<=${KEY_NAME}${MORE_NAME}${IS})${NOT_A_NUMBER}${NAMED_VALUE}`,
  `(?<=(?<![A-Za-z0-9])_auth${IS}${QUOTE}?)${BASE64}`,
  String.raw`(?<=(?<![\w-])auth${IS}["'])${BASE64}(?=\\?["'])`,
  `(?<=_gitlab_session=)[a-z0-9]{32}`,
  `(?<=key="[A-Za-z]{0,30}${PASSWORD_NAME}"[${SPACE}]{1,3}value=")${QUOTED_VALUE}`,
  // The same in XML, in a command's options, in `.netrc` and in cookies.
  `(?<=<${PASSWORD_NAME}>)${NAMED_VALUE}`,
  `(?<=<${KEY_NAME}>)${NOT_A_NUMBER}${NAMED_VALUE}`,
  `(?<=--[A-Za-z-]{0,30}${PASSWORD_NAME}[${SPACE}]{1,3}${QUOTE}?)${NAMED_VALUE}`,
  `(?<=--[A-Za-z-]{0,30}${KEY_NAME}[${SPACE}]{1,3}${QUOTE}?)${NOT_A_NUMBER}${NAMED_VALUE}`,
  `(?<=[${SPACE}](?:-u|--user)[${SPACE}=]{1,3}${QUOTE}?[^${SPACE}"':/]{1,100}:)${NOT_A_GROUP}${LOOKS_SECRET}${VALUE_CHAR}{4,}`,
  // After `curl` and in `.netrc` there can be nothing else, so these need no digit.
  `(?<=curl(?=[${SPACE}])[^\\n]{0,500}[${SPACE}](?:-u|--user)[${SPACE}=]{1,3}${QUOTE}?[^${SPACE}"':/]{1,100}:)${NOT_A_PLACEHOLDER}${VALUE_CHAR}{4,}`,
  String.raw`(?<=machine[${SPACE}\n]{1,9}(?:localhost|[\w-]{1,60}\.[\w.-]{1,100})[${SPACE}\n]{1,9}login[${SPACE}\n]{1,9}${VALUE_CHAR}{1,100}[${SPACE}\n]{1,9}password[${SPACE}\n]{1,9})${NOT_A_PLACEHOLDER}${VALUE_CHAR}{4,}`,
  `(?<=login[${SPACE}]{1,3}${VALUE_CHAR}{1,100}[${SPACE}]{1,3}password[${SPACE}]{1,3})${NOT_CODE}${LOOKS_SECRET}${VALUE_CHAR}{4,}`,
  String.raw`(?<=${anyCase("cookie")}${IS}${QUOTE}?)(?=(?:${COOKIE}){0,50}[\w.-]{1,60}=(?:${COOKIE_CHAR}){8})(?:${COOKIE}){1,200}`,
];
const SECRET = new RegExp(PATTERNS.join("|"), "g");

const held = new Set<string>();
/** Matches everything in `held`. */
let heldSecret: RegExp | undefined;

/**
 * From now on `removeSecrets` also removes these exact secrets, whatever they look like. Whatever
 * holds a key for the harness calls this before it first uses it.
 */
export function holdSecrets(secrets: string[]): void {
  for (const secret of secrets) {
    // A short one could be part of ordinary text. Others would not stand unchanged in what is kept.
    if (!/^[!-~]{16,1000}$/.test(secret)) {
      throw new Error("A secret must be 16 to 1,000 ASCII characters, without spaces");
    }
    for (const form of formsOf(secret)) held.add(form);
  }
  // The longest first, because one can be the start of another.
  const forms = [...held].sort((a, b) => b.length - a.length);
  if (forms.length > 0) heldSecret = new RegExp(forms.map(escaped).join("|"), "g");
}

/** Matches the text itself when it is part of a pattern. */
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/** The secret itself, and how it looks in a URL, in JSON and in base64. */
function formsOf(secret: string): string[] {
  const inUrl = encodeURIComponent(secret);
  const forms = [
    secret,
    inUrl,
    inUrl.replace(/%../g, (code) => code.toLowerCase()),
    JSON.stringify(secret).slice(1, -1),
  ];
  // Three bytes become four characters, so it looks different after one or two other bytes. The
  // characters that it shares with its neighbours are left out.
  for (const before of [0, 1, 2]) {
    const bytes = before + secret.length;
    const encoded = btoa("\0".repeat(before) + secret);
    const own = encoded.slice(Math.ceil((before * 8) / 6), Math.floor((bytes * 8) / 6));
    forms.push(own, own.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return forms;
}

/** Finds every secret in a text, in order. Those that overlap count as one. */
function* findSecrets(text: string): Generator<{ 0: string; index: number }> {
  if (!heldSecret) {
    yield* text.matchAll(SECRET);
    return;
  }
  const found = [...text.matchAll(heldSecret), ...text.matchAll(SECRET)]
    .map(({ 0: secret, index }) => ({ index, end: index + secret.length }))
    .sort((a, b) => a.index - b.index);
  let last: (typeof found)[number] | undefined;
  for (const next of found) {
    if (last && next.index < last.end) {
      last.end = Math.max(last.end, next.end);
      continue;
    }
    if (last) yield { 0: text.slice(last.index, last.end), index: last.index };
    last = next;
  }
  if (last) yield { 0: text.slice(last.index, last.end), index: last.index };
}

/** Never longer than the secret, so that a text within its length limit stays within it. */
const inPlaceOf = (secret: string) =>
  secret.length >= REMOVED.length ? REMOVED : "***".slice(0, secret.length);
const REMOVED = "[removed]";

/**
 * Replaces everything that has the shape of a known kind of secret. Call it on anything a person,
 * an agent or a repo wrote, before it is stored: events, briefs and DBOS's steps are kept for good.
 *
 * It also replaces the exact secrets given to `holdSecrets`. It cannot recognise any other secret
 * with no known shape, such as a password in a sentence. Decision 12 lists what it misses, and what
 * it removes by mistake. Text must be whole when it gets here, because half of a secret no longer
 * looks like one.
 *
 * `keepLast` keeps only that many characters from the end, without leaving part of a secret there.
 */
export function removeSecrets(text: string, keepLast = Infinity): string {
  let from = Math.max(0, text.length - keepLast);
  let kept = "";
  for (const { 0: secret, index } of findSecrets(text)) {
    const end = index + secret.length;
    if (end <= from) continue;
    // What was cut in half goes completely.
    if (index >= from) kept += text.slice(from, index) + inPlaceOf(secret);
    from = end;
  }
  return kept + text.slice(from);
}

/** `API_TOKEN` can be the name of the text after it, but a sentence or a path that ends so is not. */
const isName = (text: unknown): text is string =>
  typeof text === "string" && /^[\w.-]{1,60}$/.test(text);

/** A mark left where a secret was does not count as one. */
export const hasSecret = (text: string): boolean => removeSecrets(text) !== text;

/**
 * The same for every text in a JSON value, including the names of its fields. A name such as
 * `password` can give away the text in its field, and then all of that goes.
 */
export function removeSecretsFromJson(value: unknown, name = ""): unknown {
  if (typeof value === "number") {
    const cleaned = removeSecretsFromJson(String(value), name);
    return cleaned === String(value) ? value : cleaned;
  }
  if (typeof value === "string") {
    const cleaned = removeSecrets(value);
    // Between quotes too, because there a value that looks like code is none.
    const isGivenAway = ["", '"'].some((quote) => {
      const [before, after] = [`${name}=${quote}`, quote];
      return removeSecrets(before + value + after) !== removeSecrets(before) + cleaned + after;
    });
    return isGivenAway ? inPlaceOf(value) : cleaned;
  }
  if (Array.isArray(value)) {
    // Lists of variables and headers can hold pairs, such as `["Authorization", "Bearer …"]`.
    const [first] = value as unknown[];
    const isPair = value.length === 2 && isName(first);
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
      // As in `{ name: "API_TOKEN", value: "…" }` and `{ password: { value: "…" } }`.
      const itsName = key !== "value" ? key : isName(label) ? label : name;
      return [removeSecrets(key), removeSecretsFromJson(item, itsName)];
    }),
  );
}
