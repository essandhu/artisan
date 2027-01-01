import {
  hasHeldSecretInLong,
  hasSecret,
  holdSecrets,
  hasSecretInLong,
  removeSecrets,
  removeSecretsFromJson,
  removeSecretsInLong,
  SecretStream,
} from "@artisan/core";
import { describe, expect, it } from "vitest";

import { everySecret, MARK, secrets } from "./secrets.ts";

const BEGIN = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");

describe("removing secrets", () => {
  it.each(Object.entries(secrets))(
    "removes %s and keeps what is around it",
    (_, [around, secret]) => {
      const text = around.replace("@@", secret);
      const removed = removeSecrets(text);
      expect(removed).not.toContain(MARK);
      const at = around.indexOf("@@");
      const [before, after] = [around.slice(0, at), around.slice(at + 2)];
      expect(removed.startsWith(before)).toBe(true);
      // A token may take the full stop after it along.
      expect(removed.endsWith(after.replace(/^\./, ""))).toBe(true);
      expect(removed.length).toBeLessThanOrEqual(text.length);
      expect(hasSecret(text)).toBe(true);
      // Text passes through more than one place that does this.
      expect(removeSecrets(removed)).toBe(removed);
      expect(hasSecret(removed)).toBe(false);
    },
  );

  it("removes several from one text", () => {
    expect(removeSecrets(everySecret)).not.toContain(MARK);
  });

  it.each([
    "Fix the task-list so that risk-assessment-for-the-whole-team-2026 sorts first",
    "Run https://localhost:3000/app and mail erick@example.com",
    "git@github.com:acme/app.git at 5f5630d0c1b2a39485766f5e4d3c2b1a09f8e7d6",
    "const token = readToken(); const password: string = form.password;",
    "TOKEN=$NPM_TOKEN pnpm check, or API_KEY=process.env.API_KEY",
    "const token = readToken2(input, 10); const apiKey = process.env.SERVICE_KEY_2;",
    "tokens: 123456789, token_count=123456789, max_token = 100000000",
    "secret_name: database-credentials-2, and tokenizer=cl100k_base",
    "Password: at least 8 characters, 1 digit",
    "Send the header Authorization: Bearer ${apiToken2} or Bearer <token> with each call",
    "Authorization: Basic authentication, x-api-key: <your-key-goes-here-1>",
    "postgres://${DB_USER}:${DB_PASS}@localhost/app and https://user:<password>@example.com",
    "docker://node:22@sha256:9b2f1c1e6f0a4c579d3e2f7f0c9d8e11",
    "Open http://localhost:3000, admin@example.com or http://localhost:3000,admin@example.com",
    "TOKEN=<your-token-1> SECRET={{secrets.TOKEN_2}}",
    "The bearer of this certificate, and basic authorization in general",
    "9b2f1c1e-6f0a-4c57-9d3e-2f7f0c9d8e11",
    "src/task-admin-panel-permissions-page.ts and task-or-subtask-assignment-view",
    "MSG.validationErrorMessages.someLongPropertyName",
    "task_test_configurationHelperForEveryone, laughs_at_the_long_name_of_this_helper_function",
    "sk-admin-panel-permissions-page",
    "Remove the -----BEGIN CERTIFICATE----- header",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(removeSecrets(text)).toBe(text);
  });

  it("cleans every text in a JSON value", () => {
    const [, token] = secrets["a GitHub token"] ?? [];
    const value = { goal: "CSV", n: 1, none: null, list: [{ note: `use ${String(token)}` }] };
    expect(removeSecretsFromJson({ ...value, [String(token)]: true })).toEqual({
      ...value,
      list: [{ note: "use [removed]" }],
      "[removed]": true,
    });
  });

  // Text as it turns up in briefs, messages and check output.
  const value = `${MARK}hunter2c3D4`;
  it.each([
    `password='two2 words ${value}'`,
    `password := "${value}"`,
    `'password' => '${value}'`,
    `<password>${value}</password>`,
    `DB_PASS=${value}`,
    `PGPASSWORD=${value} psql`,
    `Server=db;Uid=app;Pwd=${value};`,
    `passphrase: ${value}`,
    `credentials: ${value}`,
    `ENCRYPTION_KEY=${value}`,
    `The API key: ${value}`,
    `AccountKey=${value}==;EndpointSuffix=core`,
    `authToken: '${value}'`,
    `x-auth-token: ${value}`,
    `?access_token=${value}&page=1`,
    `{\\"token\\":\\"${value}\\"}`,
    `\x1b[36mtoken\x1b[0m=\x1b[33m${value}\x1b[0m`,
    `"\\u001b[32mTOKEN\\u001b[39m=${value}"`,
    `redis://:${value}@cache:6379`,
    `mysql://root:p@ss${value}@db/app`,
    `mysqldump --password ${value} app`,
    `curl -u admin:${value} https://example.com`,
    `machine github.com login erick password ${value}`,
    `Set-Cookie: session=${value}; Path=/`,
    `Cookie: theme=dark-blue-1; session=${value}`,
    `Cookie: lang=en; session=${value}; theme=dark`,
    `COOKIE: session=${value}`,
    `{"cookie":"lang=en; session=${value}"}`,
    `Authorization: ${value}`,
    `Authorization: ApiKey ${value}`,
    `{"authorization": "${value}"}`,
    `Proxy-Authorization: AWS4-HMAC-SHA256 Credential=${value}, SignedHeaders=host`,
    `PASSWORD1=${value}`,
    `TOKEN2=${value} API_KEY2=${value}`,
    `password12_old: ${value}`,
    // Between quotes it is no code, whatever it looks like.
    `password: "Xk9(${value}"`,
    `{"password":"Xk9(${value}"}`,
    `"client_secret": "this.${value}"`,
    `mysql --password "Xk9(${value}" app`,
    `Authorization: "Xk9(${value}"`,
    `curl -u "admin:Xk9(${value}" https://example.com`,
    `DB_PASSWORD=/${value}+w==`,
    `DB_PASSWORD=Xk9fT2pLq7<${value}`,
    `DB_PASSWORD=Xk9<${value}`,
    `DB_PASSWORD=Xk9"${value}`,
    `DB_PASSWORD=Xk9fT2pLq7'${value}`,
    `<add key="ClearTextPassword" value="${value}" />`,
    `<b>PASSWORD=${value}</b>`,
    `POSTGRES_PASSWORD: /${value}`,
    `Server=db;Uid=app;Pwd=/${value};`,
    `Server=db;UID=app;PWD=/${value};`,
    `STRIPE_KEY=${value}`,
    `OPENAI_KEY: "${value}"`,
    `DEPLOY_KEY_2=${value}`,
    `GITHUB_PAT=${value}`,
    `//registry.example.com/:_auth=${value}`,
    `_auth = "${value}=="`,
    `{"auths":{"ghcr.io":{"auth":"dXNlcjpw${value}"}}}`,
  ])("removes the secret from: %s", (text) => {
    expect(removeSecrets(text)).not.toContain(MARK);
  });

  it.each([
    "const password = await hash(input.password1);",
    "password: z.string().min(8), secret: config.secret2, token: tokens[index1]",
    "if (password === confirmPassword2) return;",
    "apiKey: import.meta.env.VITE_KEY_2",
    "src/token/token2.ts:12:4 and packages/auth/password.test.ts:42:10 failed",
    'import { token2 } from "./secret/token2.ts"; secret: ./secrets/file-2.txt',
    "PWD=/home/user2/project and OLDPWD=/home/user2",
    '{"PWD":"/home/user2/project"}',
    "CACHE_KEY=node-22-linux PUBLIC_KEY=abcdef12345 PRIMARY_KEY=user_id_2",
    "cache_key: node-22-linux, keyboard: layout-105, MONKEY=banana-12345",
    'auth: "required", "auth": "oauth2", auth: { type: "basic" }, basic_auth: enabled-1',
    "The xai-grok-integration-for-the-settings-page-2 and dapi-helpers-for-the-control-plane",
    "gsk_configuration_helper_for_every_run_2, lin_api_client_configuration_for_everyone_2",
    "password: ******** and password=[redacted]",
    'password: "Password must have 8 characters"',
    "Authorization: Bearer YOUR_TOKEN_HERE, or Bearer $TOKEN",
    "TOKEN=$(cat file2) TOKEN=%TOKEN2% TOKEN=${{ secrets.TOKEN_2 }}",
    "the token: 2 of them, and the password: see page 1234",
    "resolution: {integrity: sha512-a1B2c3D4e5F6g7H8a1B2c3D4==}",
    "git@github.com:acme/app.git, https://user@host/x, ssh://git:22@host and @scope/pkg:1@x",
    '"tokenizer": "cl100k_base", max_tokens: 100000',
    "Add a login and password form to the settings page",
    "After login the password must be changed",
    "docker run -u node:node app pnpm check",
    "docker compose run --user node:node app && docker exec -u postgres:postgres db psql",
    "docker run -u 1000:1000 app, and git push -u origin feature-1",
    "Authorization: required for all 12 endpoints, see config.authorization2",
    "cookie: name=value pairs, and cookie = parse(header2)",
    "This site uses cookies: 12 of them. Cookie: see page 12345678",
  ])("leaves this alone: %s", (text) => {
    expect(removeSecrets(text)).toBe(text);
  });

  it.each(["password=@@", "mysql --password @@", "curl -u admin:@@ x", "<password>@@</password>"])(
    "removes a password of digits from: %s",
    (around) => {
      expect(removeSecrets(around.replace("@@", "12345678"))).not.toContain("12345678");
    },
  );

  it.each([
    [
      "Send Cookie: theme=darkmode; a=b with the request, then add a test",
      "Send Cookie: [removed] with the request, then add a test",
    ],
    [
      "cookie: maxAge=86400000 is too long. Never touch the admin routes",
      "cookie: [removed] is too long. Never touch the admin routes",
    ],
  ])("keeps what comes after the cookies in: %s", (text, cleaned) => {
    expect(removeSecrets(text)).toBe(cleaned);
  });

  it("does not take a sentence or a path for the name of the text after it", () => {
    const value = [
      ["Users can reset their password", "Rate-limit-5xx errors are shown"],
      ["src/auth/token", "src/session2.ts"],
      { name: "Rotate the signing key", value: "every-30-days, by cron" },
    ];
    expect(removeSecretsFromJson(value)).toEqual(value);
  });

  // The command or file makes it clear, so these need no digit.
  it.each([
    "curl -u admin:SuperSecretPw https://example.com",
    "curl -sS -X POST --user 'admin:SuperSecretPw' https://example.com",
    "machine example.com login erick password SuperSecretPw",
    "machine example.com\n  login erick\n  password SuperSecretPw\n",
  ])("removes a password without a digit from: %s", (text) => {
    expect(removeSecrets(text)).toBe(text.replace("SuperSecretPw", "[removed]"));
  });

  it.each([
    "curl -u $USER:$PASSWORD https://example.com, or curl -u <user>:<password>",
    "On this machine the login and password form is broken",
    "The cookie: x=1. Then set NODE_ENV=production before the build and add a test",
  ])("leaves this alone as well: %s", (text) => {
    expect(removeSecrets(text)).toBe(text);
  });

  // Not wanted, but known. Decision 12 lists these, so change it with them.
  it.each([
    ["kept", "passwordValue=hunter2secret9"],
    ["kept", `Cookie: a="b"; session=a1b2c3d4e5f6`],
    ["kept", "The password is hunter2secret9"],
    ["kept", "PASSWORD=onlyletters"],
    ["kept", "password=short1"],
    ["kept", "password=$tarts2024with"],
    ["kept", 'password="with\\"quote2024"'],
    ["kept", "mysql -phunter2secret9"],
    ["kept", "name: API_TOKEN\nvalue: a1B2c3D4e5F6"],
    ["kept", "password == hunter2secret9"],
    ["kept", Buffer.from("password=hunter2secret9").toString("base64")],
    ["kept", "password: Xk9(fT2pLq7m"],
    ["kept", "password=short\\\\hunter2secret9"],
    ["kept", "stripe_key: a1B2c3D4e5F6"],
    ["removed", "token: Token2Type"],
    ["removed", "password: issue-1234"],
  ])("a known limit: this is %s: %s", (what, text) => {
    expect(removeSecrets(text) === text).toBe(what === "kept");
  });

  it("uses the name of a field to recognise what is in it", () => {
    const value = "abcdef123456789";
    expect(
      removeSecretsFromJson({
        env: { API_TOKEN: value, NODE_ENV: value },
        passwords: [value],
        password: [value],
        client_secret: `${value} and the rest`,
        "x-api-key": "abcdefghijklmnopq",
        Authorization: `Basic ${value}`,
        token: "Make 2 kinds of token",
        tokens: { input: 123456789 },
        env2: [{ name: "API_TOKEN", value }],
        headers: [["Authorization", `Bearer ${value}`]],
        Cookie: `lang=en; session=${value}`,
        authorization: value,
        passwd: "Xk9(fT2pLq7mZ",
        db_password: "/k9fT2pLq7mZ",
        PWD: "/home/user2",
        auth: "dXNlcjpwYXNz",
        root_password: 12345678,
        secret: { value: "hunter2secret9" },
      }),
    ).toEqual({
      env: { API_TOKEN: "[removed]", NODE_ENV: value },
      passwords: [value],
      password: ["[removed]"],
      client_secret: "[removed]",
      "x-api-key": "[removed]",
      Authorization: "[removed]",
      token: "Make 2 kinds of token",
      tokens: { input: 123456789 },
      env2: [{ name: "API_TOKEN", value: "[removed]" }],
      headers: [["Authorization", "[removed]"]],
      Cookie: "[removed]",
      authorization: "[removed]",
      passwd: "[removed]",
      db_password: "[removed]",
      PWD: "/home/user2",
      auth: "[removed]",
      root_password: "***",
      secret: { value: "[removed]" },
    });
  });

  it("never leaves part of a secret when it keeps only the end", () => {
    for (const [around, secret] of Object.values(secrets)) {
      const text = `start ${around.replace("@@", secret)} end`;
      for (let keep = 0; keep <= text.length; keep++) {
        const kept = removeSecrets(text, keep);
        // The start of a secret may be all that is cut off, so any part of one counts.
        if (/LEAK|EAK7|aB3|3dE|dE5/.test(kept))
          throw new Error(`Keeping ${String(keep)} left ${kept}`);
        expect(kept.length).toBeLessThanOrEqual(keep);
      }
    }
    expect(removeSecrets("abcdef", 3)).toBe("def");
  });

  // A sandbox chooses this text, and a slow pattern would stop the whole server.
  it.each(
    [
      ...["A", "a1", "-", "\\n", " ", "eyJ", "eyJa.", "\\neyJ", "sk-", "SG.", "://", "://a:", ":a"],
      ...[
        "TOKEN=",
        "token_a_a=",
        "password_",
        "TOKEN=a",
        "bearer ",
        'password="',
        "--token ",
        "<token>",
        "-u a:",
        "login a password ",
        "cookie: ",
        "cookie: a=",
        "curl -u a:",
        "machine a login a password ",
        "cookie:a=b;",
        "a=b; ",
        "=aaaaaaa;",
        "Authorization: a ",
        "\x1b[0m",
        "token: \x1b[0m",
        "Authorization: ",
        "ghp_",
        "-----BEGIN ",
        "%3D",
        "auth: '",
        "_auth=",
        "A_KEY=",
        "PWD=/",
        "gsk_",
        "1:AA",
        "aaa1Q~",
      ],
      BEGIN,
      `${BEGIN}\n${"A".repeat(16)}`,
      "-----END ",
    ].map((part) => [part]),
  )("is quick on a long text of %j", (part) => {
    const text = part.repeat(Math.ceil(200_000 / part.length));
    const begunAt = performance.now();
    removeSecrets(text);
    removeSecrets(`${BEGIN}${text}`);
    removeSecrets(`TOKEN=${text}`);
    removeSecrets(`Cookie: ${text}`);
    expect(performance.now() - begunAt).toBeLessThan(2000);
  });
});

describe("removing secrets from text that arrives in pieces", () => {
  const inPieces = (pieces: Iterable<string>) => {
    const stream = new SecretStream();
    return [...pieces].map((piece) => stream.add(piece)).join("") + stream.end();
  };
  /** Any part of a secret in the examples. */
  const PART = /LEAK|EAK7|aB3|3dE|dE5/;

  it.each(Object.entries(secrets))("finds %s wherever it is split", (_, [around, secret]) => {
    const text = `Before.\n${around.replace("@@", secret)}\nAfter.`;
    const whole = removeSecrets(text);
    for (let at = 0; at <= text.length; at++) {
      expect(inPieces([text.slice(0, at), text.slice(at)])).toBe(whole);
    }
    expect(inPieces(text)).toBe(whole);
  });

  it("finds every kind in one text that comes a few characters at a time", () => {
    for (const size of [1, 7, 100]) {
      const pieces = everySecret.match(new RegExp(`[^]{1,${String(size)}}`, "g")) ?? [];
      expect(inPieces(pieces)).not.toMatch(PART);
    }
  });

  it("returns each line once it is whole, and holds a key until its end", () => {
    const stream = new SecretStream();
    expect(stream.add("One line")).toBe("");
    expect(stream.add(" here\nand ano")).toBe("One line here\n");
    expect(stream.add(`ther\n${BEGIN}\n${"A".repeat(64)}\n`)).toBe("and another\n");
    expect(stream.add(`${"B".repeat(64)}\n`)).toBe("");
    expect(stream.add(`${BEGIN.replace("BEGIN", "END")}\nMore`)).toBe("[removed]\n");
    expect(stream.end()).toBe("More");
    // What comes next is another text.
    expect(stream.add("Next\n")).toBe("Next\n");
  });

  it("recognises a value by a name that was returned before it", () => {
    const text = `machine example.com\nlogin erick\npassword\n${MARK}hunter\n`;
    expect(removeSecrets(text)).not.toContain(MARK);
    expect(inPieces(text.split(/(?<=\n)/))).toBe(removeSecrets(text));
  });

  it.each([
    ["one long value", `a=${"b".repeat(1800)}`],
    [
      "many short ones",
      Array.from({ length: 45 }, (_, i) => `${"n".repeat(50)}${String(i)}=b`).join("; "),
    ],
  ])("recognises a cookie on the line after %s", (_, cookies) => {
    const text = `Cookie: ${cookies};\nsession=${MARK}hunter2;\n  other=${MARK}hunter3\nMore\n`;
    expect(removeSecrets(text)).not.toContain(MARK);
    const returned = inPieces(text.split(/(?<=\n)/));
    expect(returned).not.toContain(MARK);
    expect(returned).toMatch(/\nMore\n$/);
  });

  it("finds a secret anywhere in a long text, and none where there is none", async () => {
    const plain = `${"const total = sum(items); ".repeat(1400)}\n`;
    expect(await hasSecretInLong(plain)).toBe(false);
    expect(await hasSecretInLong("")).toBe(false);
    for (const [name, [around, secret]] of Object.entries(secrets)) {
      // Where two pieces of the text meet.
      const text = `${plain.slice(0, 31_990)}\n${around.replace("@@", secret)}\n${plain}`;
      expect([name, await hasSecretInLong(text)]).toEqual([name, true]);
    }
  });

  it("finds only held secrets in a long text with files in it, also where two parts meet", async () => {
    const key = `long-text-${"q7".repeat(20)}`;
    holdSecrets([key]);
    const plain = "aB3d".repeat(500_000);
    expect(await hasHeldSecretInLong(`${plain} ${everySecret}`)).toBe(false);
    for (const before of [0, 1, 2]) {
      const file = Buffer.from(`${"-".repeat(before)}${key} and more`).toString("base64");
      for (const at of [0, 999_980, 2_000_000]) {
        const text = plain.slice(0, at) + file + plain.slice(at);
        expect([before, at, await hasHeldSecretInLong(text)]).toEqual([before, at, true]);
      }
    }
  });

  it("removes the same from a long text, and lets other work go on meanwhile", async () => {
    const plain = `${"const total = sum(items); ".repeat(1400)}\n`;
    // Where two pieces of the text meet.
    const text = `${plain.slice(0, 31_990)}\n${everySecret}\n${plain.repeat(10)}`;
    let turns = 0;
    const timer = setInterval(() => turns++);
    const cleaned = await removeSecretsInLong(text);
    clearInterval(timer);
    expect(cleaned).toBe(removeSecrets(text));
    expect(cleaned).not.toContain(MARK);
    expect(turns).toBeGreaterThan(5);
  });

  it("does not wait for ever for a line or key to end, and still leaves no part of a secret", () => {
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    // Wherever the long line is cut, one of these is there.
    const line = `${token} `.repeat(3000);
    const key = `${BEGIN}\n${`${MARK}${"aB3dE5".repeat(9)}\n`.repeat(1000)}`;
    for (const [text, size] of [
      [line, 999],
      [key, 999],
      [`x ${"a".repeat(50_000)}`, 7],
    ] as const) {
      const stream = new SecretStream();
      let most = 0;
      let added = 0;
      let returned = "";
      for (const piece of text.match(new RegExp(`[^]{1,${String(size)}}`, "g")) ?? []) {
        added += piece.length;
        const more = stream.add(piece);
        returned += more;
        if (more) most = Math.max(most, added);
      }
      expect(most).toBeGreaterThan(0);
      expect(returned + stream.end()).toBe(removeSecrets(text));
    }
  });

  it("never cuts a character in two", () => {
    for (const before of ["", "a"]) {
      const text = before + "\u{1F600}".repeat(20_000);
      const stream = new SecretStream();
      const parts = [stream.add(text), stream.end()];
      expect(parts[0]).not.toBe("");
      expect(parts.every((part) => part.isWellFormed())).toBe(true);
      expect(parts.join("")).toBe(text);
    }
  });

  it("leaves out the word that a text was cut off in, which may be half a secret", () => {
    const cutOff = (text: string) => {
      const stream = new SecretStream();
      return stream.add(text) + stream.end({ isCutOff: true });
    };
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    expect(cutOff(`One.\nUse ${token.slice(0, 20)}`)).toBe("One.\nUse ");
    // A mark at the end does not show that the word is whole.
    expect(cutOff("The password: Hunter!")).toBe("The password: ");
    expect(cutOff("DB password: Tr.")).toBe("DB password: ");
    // Nor does a space, between quotes.
    const quoted = 'Set DB_PASSWORD="Tr0ub4 dor and three" there';
    for (let end = quoted.indexOf("Tr0"); end <= quoted.indexOf('" '); end++) {
      expect(cutOff(quoted.slice(0, end))).not.toContain("Tr0");
    }
    expect(cutOff('Set the password: "at least 8 ')).toBe('Set the password: "at least 8 ');
    expect(cutOff("One.\n")).toBe("One.\n");
  });

  it.each([
    ["PGP PRIVATE KEY BLOCK", "Version: GnuPG v2\n\n"],
    ["RSA PRIVATE KEY", "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,A1B2\n\n"],
  ])("leaves out all of a %s that has no end", (kind, header) => {
    const begin = ["-----BEGIN", `${kind}-----`].join(" ");
    const lines = `${MARK}${"aB3dE5".repeat(9)}\n`.repeat(5);
    for (const isCutOff of [true, false]) {
      const stream = new SecretStream();
      const text = stream.add(`Key:\n${begin}\n${header}${lines}`) + stream.end({ isCutOff });
      expect(text.trim()).toBe("Key:\n[removed]");
    }
    // Data that no pattern knows goes too when there can be more of it.
    const stream = new SecretStream();
    expect(stream.add(`${begin}\n${header}short ${MARK}\n`) + stream.end({ isCutOff: true })).toBe(
      "[removed]",
    );
  });

  it("keeps what follows a sentence that only names the start of a key", () => {
    const stream = new SecretStream();
    const text = `${BEGIN} is how it starts.\nNote: it is not a key.\n`;
    expect(stream.add(text) + stream.end()).toBe(text.replace(BEGIN, "[removed]"));
  });

  it.each(["a=a=b;", "a=b;", "a=a", "a=a=b; "])("is quick on many short cookies: %j", (part) => {
    const begunAt = performance.now();
    // Short, because a pattern that tries every split would take hours on this already.
    removeSecrets(`Cookie: ${part.repeat(60)}!`);
    expect(performance.now() - begunAt).toBeLessThan(100);
    removeSecrets(`Cookie: ${part.repeat(20_000)}!`);
    expect(performance.now() - begunAt).toBeLessThan(2000);
  });

  it.each([" a:", " a: ", "\na: ", "\n\na: a", "\\na: ", "\n", " \n", "\na: \n "])(
    "is quick on what may be the header lines of a key: %j",
    (part) => {
      // Short, because a pattern that tries every split would take minutes on this already.
      const text = `${BEGIN}${part.repeat(60)}`;
      const long = `${BEGIN}${part.repeat(20_000)}`;
      const begunAt = performance.now();
      removeSecrets(`${text}!`);
      expect(performance.now() - begunAt).toBeLessThan(100);
      removeSecrets(`${long}!`);
      expect(performance.now() - begunAt).toBeLessThan(2000);
    },
  );

  it("is quick on many short lines", () => {
    const stream = new SecretStream();
    const begunAt = performance.now();
    for (let i = 0; i < 1000; i++) stream.add("password_ = some words\n");
    expect(performance.now() - begunAt).toBeLessThan(5000);
  });
});

describe("removing the exact secrets that the harness holds", () => {
  // Without a digit or a known start, so that no pattern finds it.
  const key = "plain/held+secret&without-any-known-shape";
  const elsewhere = "another-secret-of-the-harness";

  it("leaves one alone until it is held", () => {
    expect(removeSecrets(`It says ${key}.`)).toContain(key);
    holdSecrets([key, elsewhere]);
    holdSecrets([key]);
    expect(removeSecrets(`It says ${key}, ${elsewhere}.`)).toBe("It says [removed], [removed].");
    expect(hasSecret(key)).toBe(true);
  });

  it("removes it from every text in a JSON value", () => {
    expect(removeSecretsFromJson({ [key]: [`a${key}b`] })).toEqual({
      "[removed]": ["a[removed]b"],
    });
  });

  it("removes it as it stands in form data, where more characters are encoded", () => {
    const unusual = "not!real'(key)*with~all+of/them";
    holdSecrets([unusual]);
    const form = new URLSearchParams({ key: unusual, next: "1" }).toString();
    const lower = form.replace(/%../g, (code) => code.toLowerCase());
    expect(removeSecrets(form)).toBe("key=[removed]&next=1");
    expect(removeSecrets(lower)).toBe("key=[removed]&next=1");
  });

  it("removes it as it stands in a URL or in base64, wherever it starts there", () => {
    const lower = encodeURIComponent(key).replace(/%../g, (code) => code.toLowerCase());
    expect(removeSecrets(`/?q=${encodeURIComponent(key)}&r=${lower}&s`)).toBe(
      "/?q=[removed]&r=[removed]&s",
    );
    for (const before of ["", "u", "us", "use", "user:"]) {
      for (const encoding of ["base64", "base64url"] as const) {
        const encoded = Buffer.from(`${before}${key} and more`).toString(encoding);
        const left = removeSecrets(encoded).split("[removed]");
        expect(left, encoded).toHaveLength(2);
        // What stands around it, with at most a few bits of its first and last letter.
        expect(Buffer.from(left[0] ?? "", encoding).toString("latin1")).toHaveLength(before.length);
        expect(left[1]?.length).toBeLessThanOrEqual(15);
      }
    }
  });

  it("leaves no part of it next to another kind of secret, or where text is cut", () => {
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    expect(removeSecrets(`${key}${token}`)).not.toMatch(/plain|shape|gh/);
    expect(removeSecrets(`PASSWORD=x1${key} end`)).toBe("PASSWORD=[removed] end");
    for (let keep = 1; keep < key.length + 4; keep++) {
      expect("[removed] end").toContain(removeSecrets(`${key} end`, keep));
    }
  });

  it("removes it from text that arrives in pieces, wherever it is split", () => {
    const inUrl = encodeURIComponent(key);
    const read = (pieces: string[], isCutOff = false) => {
      const stream = new SecretStream();
      return pieces.map((piece) => stream.add(piece)).join("") + stream.end({ isCutOff });
    };
    const text = `Before.\nIt says ${key} and ${inUrl}.\nAfter.`;
    const cleaned = "Before.\nIt says [removed] and [removed].\nAfter.";
    for (let at = 0; at <= text.length; at++) {
      expect(read([text.slice(0, at), text.slice(at)])).toBe(cleaned);
    }
    expect(read(text.match(/[^]/g) ?? [])).toBe(cleaned);
    // Half of it is left out if no more comes.
    expect(read([`It says ${key.slice(0, -1)}`], true)).toBe("It says ");
    // A very long line is returned in parts, which must not divide it either.
    for (let after = 15_900; after <= 16_100; after += 10) {
      const line = ["x ".repeat(10_000), key, " y".repeat(after / 2)].join("");
      expect(read([line])).toBe(line.replace(key, "[removed]"));
    }
  });

  it("refuses one that it could not remove, and does not repeat it", () => {
    for (const bad of [
      "too-short",
      "with a space in the middle",
      "ends-with-a-new-line\n",
      "ünï-code-is-not-ascii",
    ]) {
      expect(() => {
        holdSecrets([bad]);
      }).toThrow(/^A secret/);
    }
  });
});
