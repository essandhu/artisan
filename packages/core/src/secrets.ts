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
const COOKIE = String.raw`[\w.-]{1,60}=`;
/**
 * A cookie with others after it. The sentence after the last one stays. Each has to end in `;`,
 * because a value can hold `=` too, and there must be only one way to divide a text into cookies.
 */
const COOKIE_BEFORE = String.raw`${COOKIE}(?:${COOKIE_CHAR})*;[${SPACE}]{0,3}(?=${COOKIE})`;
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
  // Private keys. One that was cut off has no end, so whatever looks like key data goes too, with
  // the lines such as `Version: …` before it. Each of those starts after a line break and cannot
  // contain one, so that there is only one way to divide a text into them.
  String.raw`-----BEGIN ${KEY_WORDS}(?:(?:[^-]|-(?!----(?:BEGIN|END) ))*-----END ${KEY_WORDS}|(?:(?:(?:[\r\n]|\\[nr]){1,4}[A-Za-z-]{1,30}: [^\r\n\\]{0,200}){1,5}(?=(?:\s|\\[nr])*[A-Za-z0-9+/=]{16}))?(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)`,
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
  String.raw`(?<=${anyCase("cookie")}${IS}${QUOTE}?)(?=(?:${COOKIE_BEFORE}){0,50}${COOKIE}(?:${COOKIE_CHAR}){8})(?:${COOKIE_BEFORE}){0,199}${COOKIE}(?:${COOKIE_CHAR})*`,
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

/** The secret itself, and how it looks in a URL, in form data, in JSON and in base64. */
function formsOf(secret: string): string[] {
  const inForm = new URLSearchParams([["", secret]]).toString().slice(1);
  const forms = [secret, JSON.stringify(secret).slice(1, -1)];
  for (const encoded of [encodeURIComponent(secret), inForm]) {
    forms.push(
      encoded,
      encoded.replace(/%../g, (code) => code.toLowerCase()),
    );
  }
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
 * looks like one. For text that arrives in pieces there is `SecretStream`.
 *
 * `keepLast` keeps only that many characters from the end, without leaving part of a secret there.
 */
export function removeSecrets(text: string, keepLast = Infinity): string {
  return cleanPart(text, Math.max(0, text.length - keepLast), text.length).cleaned;
}

/**
 * Cleans the part of a text from `from` up to `to`, by what is in all of it. If a secret crosses
 * `to`, it goes as a whole: the part then ends where the secret does, and `crossing` is its start.
 */
function cleanPart(
  text: string,
  from: number,
  to: number,
): { cleaned: string; end: number; crossing?: number } {
  let cleaned = "";
  let end = from;
  for (const { 0: secret, index } of findSecrets(text)) {
    if (index >= to) break;
    const secretEnd = index + secret.length;
    if (secretEnd <= end) continue;
    // What was cut in half goes completely.
    if (index >= end) cleaned += text.slice(end, index) + inPlaceOf(secret);
    end = secretEnd;
    if (end > to) return { cleaned, end, crossing: index };
  }
  return { cleaned: cleaned + text.slice(end, to), end: Math.max(end, to) };
}

/** How much of the newest text goes on waiting when a line or key gets too long. */
const MAX_HELD = 16_000;
/** How far before a secret its name can start. No pattern above looks back further than this. */
const MAX_BEFORE = 1500;
/** A secret that is still going on after this is no real one. */
const MAX_SECRET = 100_000;
/** A private key that has begun and not ended. It is the only kind of secret with many lines. */
const OPEN_KEY = new RegExp(`-----BEGIN ${KEY_WORDS}(?![^]*-----(?:BEGIN|END) ${KEY_WORDS})`);

/**
 * Where a run of cookies that goes on after this place may have begun: `;` and up to three spaces
 * join one to the next, also over the end of a line.
 */
function startOfCookies(text: string, to: number): number {
  let at = to;
  for (;;) {
    const joint = /;\s{1,3}$/.exec(text.slice(Math.max(0, at - 4), at));
    if (joint) at -= joint[0].length;
    else if (at === to) return to;
    const begunAt = at;
    while (at > 0 && /\S/.test(text.charAt(at - 1))) at--;
    if (at === begunAt) return at;
  }
}

/**
 * Removes secrets from a text that arrives in pieces, which may split a secret anywhere. What it
 * returns, put together, has the same secrets removed as if `removeSecrets` had the whole text.
 *
 * It returns whole lines, and holds a private key until its end. Cookies can go on after the end of
 * a line too, but each is recognised by what came before it. It returns part of a line or key that gets very long, but never the newest
 * 16,000 characters.
 */
export class SecretStream {
  /** What was returned last, which can give away what follows it, and then what is held. */
  #text = "";
  #returned = 0;

  /** Returns what became safe to store with this piece, which is often nothing. */
  add(piece: string): string {
    this.#text += piece;
    const held = this.#text.length - this.#returned;
    // Looking through it for each small piece of a long line would be slow.
    if (!piece.includes("\n") && held <= 2 * MAX_HELD) return "";

    let to = this.#text.lastIndexOf("\n") + 1;
    const key = OPEN_KEY.exec(this.#text)?.index ?? -1;
    if (key >= 0) to = Math.min(to, key);
    if (held > 2 * MAX_HELD) to = Math.max(to, this.#text.length - MAX_HELD);
    // Not between the two halves of one character.
    if (/^[\uDC00-\uDFFF]/.test(this.#text.slice(to, to + 1))) to -= 1;
    return this.#take(to);
  }

  /**
   * Returns the rest, and starts again with a new text. If the text was cut off, the word it ends in
   * is left out, because it could be the first half of a secret. So is all of a key without an end.
   */
  end({ isCutOff = false } = {}): string {
    let to = this.#text.length;
    const key = isCutOff ? (OPEN_KEY.exec(this.#text)?.index ?? -1) : -1;
    if (key >= 0) {
      to = key;
    } else if (isCutOff) {
      while (to > this.#returned && /\S/.test(this.#text.charAt(to - 1))) to--;
    }
    // A quoted value can have spaces, and the start of one can be too short to recognise. With more
    // text after it, which is not returned, it is found if it could have gone on.
    if (isCutOff) this.#text += "0".repeat(8);
    const isKeyNew = key >= this.#returned;
    const rest = this.#take(to) + (isKeyNew ? REMOVED : "");
    this.#text = "";
    this.#returned = 0;
    return rest;
  }

  #take(to: number): string {
    if (to <= this.#returned) return "";
    const { cleaned, end, crossing = end } = cleanPart(this.#text, this.#returned, to);
    // The rest of a secret can only be recognised by its start, and a cookie by those before it.
    const before = Math.max(0, end - MAX_HELD, startOfCookies(this.#text, end) - MAX_BEFORE);
    // Lines of code can look like a run of cookies, and keeping those would be slow.
    const cookies = /cookie/i.test(this.#text.slice(before, end)) ? before : end;
    const forget = Math.max(0, end - MAX_SECRET, Math.min(end - MAX_BEFORE, crossing, cookies));
    this.#text = this.#text.slice(forget);
    this.#returned = end - forget;
    return cleaned;
  }
}

/** How much text these two look through before they let other work go on. */
const MAX_AT_ONCE = 32_000;

/**
 * The same as `hasSecret`, for a text so long that looking through it takes seconds. Everything
 * else in the process can go on in between.
 */
export async function hasSecretInLong(text: string): Promise<boolean> {
  const stream = new SecretStream();
  let checked = 0;
  const isChanged = (cleaned: string) => {
    const isSame = text.startsWith(cleaned, checked);
    checked += cleaned.length;
    return !isSame;
  };
  for (let at = 0; at < text.length; at += MAX_AT_ONCE) {
    if (isChanged(stream.add(text.slice(at, at + MAX_AT_ONCE)))) return true;
    await new Promise((resolve) => setTimeout(resolve));
  }
  return isChanged(stream.end()) || checked !== text.length;
}

/** How much of a text is searched for held secrets before other work goes on. */
const HELD_AT_ONCE = 1_000_000;

/**
 * Whether a long text holds one of the exact secrets given to `holdSecrets`, in any of their forms.
 * Unlike the shapes of known kinds, these do not turn up by chance in an image or PDF as base64.
 */
export async function hasHeldSecretInLong(text: string): Promise<boolean> {
  // A secret may lie across two parts, so each goes on into the next.
  const longest = Math.max(0, ...[...held].map(({ length }) => length));
  for (let at = 0; heldSecret && at < text.length; at += HELD_AT_ONCE) {
    if (text.slice(at, at + HELD_AT_ONCE + longest).search(heldSecret) >= 0) return true;
    await new Promise((resolve) => setTimeout(resolve));
  }
  return false;
}

/**
 * The same as `removeSecrets`, for a text so long that looking through it takes seconds. Everything
 * else in the process can go on in between.
 */
export async function removeSecretsInLong(text: string): Promise<string> {
  const stream = new SecretStream();
  const cleaned: string[] = [];
  for (let at = 0; at < text.length; at += MAX_AT_ONCE) {
    cleaned.push(stream.add(text.slice(at, at + MAX_AT_ONCE)));
    await new Promise((resolve) => setTimeout(resolve));
  }
  cleaned.push(stream.end());
  return cleaned.join("");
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
