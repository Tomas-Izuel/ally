import { describe, expect, it } from "bun:test";

import { parseEnv } from "./env";

// A 32-byte key, hex-encoded (64 chars) — built via `.repeat` rather than a hand-typed literal so
// its length is trivially correct (32 bytes = 64 hex chars) by construction, not by counting.
const validKeyHex = "ab".repeat(32);

describe("@ally/connector-core env — happy path", () => {
  it("parses a well-formed 64-char hex CONNECTOR_SECRET_KEY", () => {
    const env = parseEnv({ CONNECTOR_SECRET_KEY: validKeyHex });
    expect(env.CONNECTOR_SECRET_KEY).toBe(validKeyHex);
  });

  it("accepts uppercase hex too", () => {
    const env = parseEnv({ CONNECTOR_SECRET_KEY: validKeyHex.toUpperCase() });
    expect(env.CONNECTOR_SECRET_KEY).toBe(validKeyHex.toUpperCase());
  });
});

describe("@ally/connector-core env — fail-fast on missing/invalid key", () => {
  it("throws a clear error when CONNECTOR_SECRET_KEY is missing", () => {
    expect(() => parseEnv({})).toThrow(/CONNECTOR_SECRET_KEY/);
  });

  it("throws when the key is too short (not 32 bytes)", () => {
    expect(() => parseEnv({ CONNECTOR_SECRET_KEY: validKeyHex.slice(0, 60) })).toThrow(
      /CONNECTOR_SECRET_KEY/,
    );
  });

  it("throws when the key is too long", () => {
    expect(() => parseEnv({ CONNECTOR_SECRET_KEY: `${validKeyHex}ab` })).toThrow(
      /CONNECTOR_SECRET_KEY/,
    );
  });

  it("throws when the key isn't valid hex", () => {
    const notHex = "z".repeat(64);
    expect(() => parseEnv({ CONNECTOR_SECRET_KEY: notHex })).toThrow(/CONNECTOR_SECRET_KEY/);
  });

  it("error message mentions the exact generation command (openssl rand -hex 32) for an invalid-format key", () => {
    // The "missing entirely" case fails Zod's base `string` check before the `.regex()` custom
    // message is ever evaluated (same behavior as packages/auth/src/env.ts's precedent — its own
    // tests only assert the field name appears, not the custom message, for a purely-missing var).
    // A malformed-but-present value does reach `.regex()`, so this is where the hint is asserted.
    expect(() => parseEnv({ CONNECTOR_SECRET_KEY: "not-hex-at-all" })).toThrow(
      /openssl rand -hex 32/,
    );
  });
});
