import { describe, expect, it } from "bun:test";

import { parseEnv } from "./env";

const validEnv = {
  NOTION_CONNECTOR_CLIENT_ID: "dummy-connector-client-id",
  NOTION_CONNECTOR_CLIENT_SECRET: "dummy-connector-client-secret",
  NOTION_CONNECTOR_REDIRECT_URI: "http://localhost:3000/api/connectors/notion/callback",
  BETTER_AUTH_SECRET: "dummy-better-auth-secret-reused-for-state-signing",
};

describe("connectors/notion env — happy path", () => {
  it("parses a fully-populated, well-formed environment", () => {
    const env = parseEnv(validEnv);

    expect(env.NOTION_CONNECTOR_CLIENT_ID).toBe(validEnv.NOTION_CONNECTOR_CLIENT_ID);
    expect(env.NOTION_CONNECTOR_CLIENT_SECRET).toBe(validEnv.NOTION_CONNECTOR_CLIENT_SECRET);
    expect(env.NOTION_CONNECTOR_REDIRECT_URI).toBe(validEnv.NOTION_CONNECTOR_REDIRECT_URI);
    expect(env.BETTER_AUTH_SECRET).toBe(validEnv.BETTER_AUTH_SECRET);
  });
});

describe("connectors/notion env — fail-fast on missing/invalid vars", () => {
  for (const key of Object.keys(validEnv) as (keyof typeof validEnv)[]) {
    it(`throws a clear error when ${key} is missing`, () => {
      const { [key]: _omit, ...rest } = validEnv;

      expect(() => parseEnv(rest)).toThrow(new RegExp(key));
    });
  }

  it("throws when NOTION_CONNECTOR_REDIRECT_URI is not a valid URL", () => {
    expect(() => parseEnv({ ...validEnv, NOTION_CONNECTOR_REDIRECT_URI: "not-a-url" })).toThrow(
      /NOTION_CONNECTOR_REDIRECT_URI/,
    );
  });
});
