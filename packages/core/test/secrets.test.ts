import { hasSecret, removeSecrets, removeSecretsFromJson } from "@artisan/core";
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
    });
  });

  it("never leaves part of a secret when it keeps only the end", () => {
    const text = `start ${everySecret} end`;
    for (let keep = 0; keep <= text.length; keep++) {
      const kept = removeSecrets(text, keep);
      // The start of a secret may be all that is cut off, so any part of one counts.
      if (/LEAK|EAK7|aB3|3dE|dE5/.test(kept))
        throw new Error(`Keeping ${String(keep)} left ${kept}`);
      expect(kept.length).toBeLessThanOrEqual(keep);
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
        "Authorization: ",
        "ghp_",
        "-----BEGIN ",
        "%3D",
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
    expect(performance.now() - begunAt).toBeLessThan(2000);
  });
});
