import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { testUtils } from "better-auth/plugins";
import { Hono } from "hono";

import { db, schema } from "@ally/db";

import { sessionMiddleware, type SessionVariables } from "./session";

/**
 * T7 — tests the session middleware in isolation, without any OAuth
 * roundtrip. Requires a live Postgres (docker compose, T1) because it
 * exercises the same real `auth.api.getSession` call the middleware makes.
 *
 * Session seeding follows the exact same pattern established in T5
 * (packages/auth/src/session.integration.test.ts): `user`/`account` rows are
 * inserted directly via @ally/db (no better-auth involved on the write
 * side), and a validly HMAC-signed session cookie is minted through a
 * throwaway auxiliary `betterAuth()` instance (sharing the real `db`,
 * `schema`, and `secret`) using better-auth's own `testUtils()` plugin —
 * hand-signing the cookie is not an option, `better-auth`'s signature scheme
 * is not part of its public export surface (see T5's dev log entry for the
 * full reasoning). See packages/auth/README.md's "Testing" section too.
 *
 * A small standalone Hono app (`probeApp`) wires only the middleware under
 * test plus a diagnostic route reading c.get("user")/c.get("session") — kept
 * separate from the production `app` (apps/api/src/app.ts) so no test-only
 * route ever ships on the real HTTP surface. `GET /me` is T8's job, not this
 * task's.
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

describe("session middleware (T7)", () => {
  const probeApp = new Hono<{ Variables: SessionVariables }>()
    .use("*", sessionMiddleware)
    .get("/__probe", (c) => c.json({ user: c.get("user"), session: c.get("session") }));

  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let testCtx: BetterAuthTestContext;

  const seededUserId = crypto.randomUUID();
  const seededAccountId = crypto.randomUUID();
  const seededEmail = `t7-seed-${seededUserId}@example.test`;

  beforeAll(async () => {
    await db.insert(schema.user).values({
      id: seededUserId,
      name: "T7 Middleware Seed",
      email: seededEmail,
      emailVerified: true,
    });

    await db.insert(schema.account).values({
      id: seededAccountId,
      accountId: "google-sub-t7-seed",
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
    // session row created below along with the seeded account row.
    await testCtx.test.deleteUser(seededUserId);
  });

  it("leaves user/session as null when the request has no session cookie", async () => {
    const res = await probeApp.request("/__probe");
    const body = (await res.json()) as { user: unknown; session: unknown };

    expect(body.user).toBeNull();
    expect(body.session).toBeNull();
  });

  it("populates user/session in context from a valid seeded session cookie", async () => {
    const { headers } = await testCtx.test.login({ userId: seededUserId });

    const res = await probeApp.request("/__probe", { headers });
    const body = (await res.json()) as {
      user: { id: string; email: string } | null;
      session: { userId: string } | null;
    };

    expect(body.user?.id).toBe(seededUserId);
    expect(body.user?.email).toBe(seededEmail);
    expect(body.session?.userId).toBe(seededUserId);
  });

  it("degrades to null instead of throwing when auth.api.getSession itself fails", async () => {
    // Malformed cookie header — exercises the middleware's catch path
    // (architecture doc §5: "degrada a null si la lookup falla, no 500").
    const res = await probeApp.request("/__probe", {
      headers: { cookie: "better-auth.session_token=not-a-valid-token" },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: unknown; session: unknown };
    expect(body.user).toBeNull();
    expect(body.session).toBeNull();
  });
});
