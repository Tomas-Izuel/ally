import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { testUtils } from "better-auth/plugins";

import { SessionResponse } from "@ally/contracts";
import { db, schema } from "@ally/db";

import { app } from "../app";

/**
 * T8 — GET /me, exercised through the real production `app` (apps/api/src/
 * app.ts), not a probe app: this is the actual HTTP surface T8 adds, so the
 * test goes through the full chain (sessionMiddleware -> requireAuth -> the
 * /me handler).
 *
 * Session seeding follows the exact same pattern as T5/T7
 * (packages/auth/src/session.integration.test.ts,
 * apps/api/src/middleware/session.test.ts): `user`/`account` rows inserted
 * directly via @ally/db (no better-auth on the write side), and a validly
 * HMAC-signed session cookie minted through a throwaway auxiliary
 * `betterAuth()` instance (sharing the real `db`/`schema`/`secret`) via
 * better-auth's own `testUtils()` plugin — hand-signing the cookie is not an
 * option, better-auth's signature scheme isn't part of its public export
 * surface (see T5's dev log entry for the full reasoning).
 *
 * Requires a live Postgres (docker compose, T1) and apps/api/.env (T7) to be
 * present locally.
 */
function createTestOnlyAuth(params: {
  db: typeof db;
  schema: typeof schema;
  secret: string;
  baseURL: string;
}) {
  return betterAuth({
    database: drizzleAdapter(params.db, { provider: "pg", schema: params.schema }),
    secret: params.secret,
    baseURL: params.baseURL,
    plugins: [testUtils()],
  });
}

describe("GET /me (T8)", () => {
  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let testCtx: BetterAuthTestContext;

  const seededUserId = crypto.randomUUID();
  const seededAccountId = crypto.randomUUID();
  const seededEmail = `t8-seed-${seededUserId}@example.test`;

  beforeAll(async () => {
    await db.insert(schema.user).values({
      id: seededUserId,
      name: "T8 Me Seed",
      email: seededEmail,
      emailVerified: true,
    });

    // Only a "google" account is seeded — asserts linkedProviders reflects
    // exactly the seeded rows (["google"]), not every AuthProvider.
    await db.insert(schema.account).values({
      id: seededAccountId,
      accountId: "google-sub-t8-seed",
      providerId: "google",
      userId: seededUserId,
      accessToken: "seeded-access-token-value",
    });

    const testOnlyAuth = createTestOnlyAuth({
      db,
      schema,
      secret: process.env.BETTER_AUTH_SECRET!,
      baseURL: process.env.BETTER_AUTH_URL!,
    });
    testCtx = await testOnlyAuth.$context;
  });

  afterAll(async () => {
    // ON DELETE CASCADE (packages/db/src/schema/auth.ts) removes the
    // seeded session/account rows along with the user.
    await testCtx.test.deleteUser(seededUserId);
  });

  it("returns 401 without a session cookie", async () => {
    const res = await app.request("/me");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  it("returns 200 with a SessionResponse-valid body reflecting the seeded session", async () => {
    const { headers } = await testCtx.test.login({ userId: seededUserId });

    const res = await app.request("/me", { headers });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { user: { createdAt: unknown } };
    // The real assertion this task cares about: /me's body must validate
    // against @ally/contracts's SessionResponse — the contract is the
    // guarantee of the output shape, not just these individual field checks.
    const parsed = SessionResponse.parse(body);

    expect(parsed.user.id).toBe(seededUserId);
    expect(parsed.user.email).toBe(seededEmail);
    expect(parsed.user.name).toBe("T8 Me Seed");
    expect(parsed.user.emailVerified).toBe(true);
    // Seeded user never set `image` -> better-auth/DB default is null/undefined
    // -> SessionUser requires `image: string | null` (T6 anti-drift note).
    expect(parsed.user.image).toBeNull();
    // createdAt must already be an ISO string in the raw JSON body (not a
    // Date), and SessionResponse.parse would have thrown otherwise.
    expect(typeof body.user.createdAt).toBe("string");
    expect(parsed.user.linkedProviders).toEqual(["google"]);
    expect(typeof parsed.session.expiresAt).toBe("string");
  });
});
