import { describe, expect, it } from "bun:test";

import { parseEnv } from "./env";

const validEnv = {
  BETTER_AUTH_SECRET: "dummy-secret-value-not-real",
  BETTER_AUTH_URL: "http://localhost:3000",
  TRUSTED_ORIGINS: "http://localhost:5173",
  GOOGLE_CLIENT_ID: "dummy-google-client-id",
  GOOGLE_CLIENT_SECRET: "dummy-google-client-secret",
  NOTION_CLIENT_ID: "dummy-notion-client-id",
  NOTION_CLIENT_SECRET: "dummy-notion-client-secret",
};

describe("@ally/auth env — happy path", () => {
  it("parses a fully-populated, well-formed environment", () => {
    const env = parseEnv(validEnv);

    expect(env.BETTER_AUTH_SECRET).toBe(validEnv.BETTER_AUTH_SECRET);
    expect(env.BETTER_AUTH_URL).toBe(validEnv.BETTER_AUTH_URL);
    expect(env.GOOGLE_CLIENT_ID).toBe(validEnv.GOOGLE_CLIENT_ID);
    expect(env.NOTION_CLIENT_ID).toBe(validEnv.NOTION_CLIENT_ID);
  });

  it("splits a comma-separated TRUSTED_ORIGINS into a trimmed array", () => {
    const env = parseEnv({
      ...validEnv,
      TRUSTED_ORIGINS: "http://localhost:5173, http://localhost:5174",
    });

    expect(env.TRUSTED_ORIGINS).toEqual(["http://localhost:5173", "http://localhost:5174"]);
  });
});

describe("@ally/auth env — fail-fast on missing/invalid vars", () => {
  for (const key of Object.keys(validEnv) as (keyof typeof validEnv)[]) {
    it(`throws a clear error when ${key} is missing`, () => {
      const { [key]: _omit, ...rest } = validEnv;

      expect(() => parseEnv(rest)).toThrow(new RegExp(key));
    });
  }

  it("throws when BETTER_AUTH_URL is not a valid URL", () => {
    expect(() => parseEnv({ ...validEnv, BETTER_AUTH_URL: "not-a-url" })).toThrow(/BETTER_AUTH_URL/);
  });

  it("throws when TRUSTED_ORIGINS is an empty string", () => {
    expect(() => parseEnv({ ...validEnv, TRUSTED_ORIGINS: "" })).toThrow(/TRUSTED_ORIGINS/);
  });
});
