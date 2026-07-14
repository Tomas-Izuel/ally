import { describe, expect, it } from "bun:test";
import { AuthProvider, SessionResponse, SessionUser } from "./auth";

const validUser: SessionUser = {
  id: "user_123",
  name: "Ada Lovelace",
  email: "ada@example.com",
  emailVerified: true,
  image: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
  linkedProviders: ["google", "notion"],
};

const validSession: SessionResponse = {
  user: validUser,
  session: {
    expiresAt: new Date("2026-02-01T00:00:00.000Z").toISOString(),
  },
};

describe("AuthProvider", () => {
  it("accepts the known providers", () => {
    expect(AuthProvider.parse("google")).toBe("google");
    expect(AuthProvider.parse("notion")).toBe("notion");
  });

  it("rejects an unknown provider", () => {
    expect(() => AuthProvider.parse("github")).toThrow();
  });
});

describe("SessionUser", () => {
  it("accepts a valid user, including an empty linkedProviders array", () => {
    expect(SessionUser.parse(validUser)).toEqual(validUser);
    expect(SessionUser.parse({ ...validUser, linkedProviders: [] })).toEqual({
      ...validUser,
      linkedProviders: [],
    });
  });

  it("accepts a null image (matches the nullable DB column)", () => {
    expect(SessionUser.parse({ ...validUser, image: null }).image).toBeNull();
  });

  it("rejects a user missing a required field", () => {
    const { email: _email, ...missingEmail } = validUser;
    expect(() => SessionUser.parse(missingEmail)).toThrow();
  });

  it("rejects an unknown provider inside linkedProviders", () => {
    // Deliberately malformed input (as it would arrive over the wire, untyped) — cast past
    // the compile-time literal union so we can exercise the runtime rejection path.
    const malformed: unknown = { ...validUser, linkedProviders: ["google", "github"] };
    expect(() => SessionUser.parse(malformed)).toThrow();
  });
});

describe("SessionResponse", () => {
  it("accepts a valid session response — the exact shape GET /me returns", () => {
    expect(SessionResponse.parse(validSession)).toEqual(validSession);
  });

  it("rejects a response missing the session envelope", () => {
    const { session: _session, ...missingSession } = validSession;
    expect(() => SessionResponse.parse(missingSession)).toThrow();
  });

  it("rejects a response whose nested user has an unknown linked provider", () => {
    const malformed: unknown = {
      ...validSession,
      user: { ...validUser, linkedProviders: ["notion", "slack"] },
    };
    expect(() => SessionResponse.parse(malformed)).toThrow();
  });
});
