import { describe, expect, it } from "vitest";

import { databaseUrl } from "@artisan/db";

describe("databaseUrl", () => {
  it("uses DATABASE_URL when it is set", () => {
    expect(databaseUrl({ DATABASE_URL: "postgres://elsewhere/db" })).toBe(
      "postgres://elsewhere/db",
    );
  });

  it.each([{}, { DATABASE_URL: "" }])("falls back to the Compose database for %j", (env) => {
    expect(databaseUrl(env)).toBe("postgres://artisan:artisan@127.0.0.1:54329/artisan");
  });
});
