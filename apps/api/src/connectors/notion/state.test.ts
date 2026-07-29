import { describe, expect, it } from "bun:test";

import { InvalidStateError, signState, verifyState } from "./state";

const secret = "test-state-secret-value-not-real";

describe("signState / verifyState", () => {
  it("round-trips: a freshly signed state verifies back to the same userId", () => {
    const state = signState({ userId: "user-123", secret });

    const result = verifyState({ state, secret });

    expect(result.userId).toBe("user-123");
  });

  it("produces a URL-safe string (no characters that need percent-encoding in a query param)", () => {
    const state = signState({ userId: "user-123", secret });

    expect(state).toMatch(/^[A-Za-z0-9_.-]+$/);
  });

  it("rejects a state signed with a different secret", () => {
    const state = signState({ userId: "user-123", secret });

    expect(() => verifyState({ state, secret: "a-completely-different-secret" })).toThrow(
      InvalidStateError,
    );
  });

  it("rejects a tampered payload (userId swapped after signing)", () => {
    const state = signState({ userId: "user-123", secret });
    const [payloadB64, signature] = state.split(".");
    const payload = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8"));
    const tamperedPayload = Buffer.from(JSON.stringify({ ...payload, userId: "attacker-999" })).toString(
      "base64url",
    );
    const tamperedState = `${tamperedPayload}.${signature}`;

    expect(() => verifyState({ state: tamperedState, secret })).toThrow(InvalidStateError);
  });

  it("rejects a malformed state (missing the signature segment)", () => {
    expect(() => verifyState({ state: "not-a-real-state", secret })).toThrow(InvalidStateError);
  });

  it("rejects an expired state", () => {
    const state = signState({ userId: "user-123", secret, ttlMs: -1 });

    expect(() => verifyState({ state, secret })).toThrow(/expired/i);
  });

  it("two states signed for the same userId are not identical (nonce prevents collisions)", () => {
    const first = signState({ userId: "user-123", secret });
    const second = signState({ userId: "user-123", secret });

    expect(first).not.toBe(second);
  });
});
