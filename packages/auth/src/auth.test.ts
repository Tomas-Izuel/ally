import { beforeAll, describe, expect, it } from "bun:test";

describe("@ally/auth auth instance (bootstrap, no schema wired yet)", () => {
  beforeAll(() => {
    // @ally/db's SQL client is lazy — no connection is opened until the
    // first query — so a well-formed but unreachable connection string is
    // enough to construct `auth` without a live database (mirrors
    // packages/db/src/index.test.ts).
    process.env.DATABASE_URL ??= "postgres://user:password@localhost:5432/ally_test";
    process.env.BETTER_AUTH_SECRET ??= "dummy-secret-value-not-real";
    process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
    process.env.TRUSTED_ORIGINS ??= "http://localhost:5173";
    process.env.GOOGLE_CLIENT_ID ??= "dummy-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET ??= "dummy-google-client-secret";
    process.env.NOTION_CLIENT_ID ??= "dummy-notion-client-id";
    process.env.NOTION_CLIENT_SECRET ??= "dummy-notion-client-secret";
  });

  it("constructs without throwing", async () => {
    const { auth } = await import("./auth");

    expect(auth).toBeDefined();
    expect(typeof auth.handler).toBe("function");
  });

  it("configures google and notion as social providers with the env-provided credentials", async () => {
    const { auth } = await import("./auth");

    expect(auth.options.socialProviders?.google?.clientId).toBe("dummy-google-client-id");
    expect(auth.options.socialProviders?.google?.clientSecret).toBe("dummy-google-client-secret");
    expect(auth.options.socialProviders?.notion?.clientId).toBe("dummy-notion-client-id");
    expect(auth.options.socialProviders?.notion?.clientSecret).toBe("dummy-notion-client-secret");
  });

  it("does NOT configure emailAndPassword (identity-only social login)", async () => {
    const { auth } = await import("./auth");

    expect(Object.hasOwn(auth.options, "emailAndPassword")).toBe(false);
  });

  it("encrypts OAuth tokens, refreshes on sign-in, and links google/notion by email", async () => {
    const { auth } = await import("./auth");

    expect(auth.options.account?.encryptOAuthTokens).toBe(true);
    expect(auth.options.account?.updateAccountOnSignIn).toBe(true);
    expect(auth.options.account?.accountLinking?.enabled).toBe(true);
    expect(auth.options.account?.accountLinking?.trustedProviders).toEqual(["google", "notion"]);
  });

  it("reads secret, baseURL and trustedOrigins from the environment", async () => {
    const { auth } = await import("./auth");

    expect(auth.options.secret).toBe("dummy-secret-value-not-real");
    expect(auth.options.baseURL).toBe("http://localhost:3000");
    expect(auth.options.trustedOrigins).toEqual(["http://localhost:5173"]);
  });
});
