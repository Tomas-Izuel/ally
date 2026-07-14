import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { testUtils } from "better-auth/plugins";

import type { db as Db, schema as Schema } from "@ally/db";

/**
 * Factory (not env-sensitive at import time, unlike `@ally/db` and `./auth`)
 * so its return type can be captured via `ReturnType` below — a `betterAuth`
 * call built inline inside `beforeAll` loses the concrete plugin-derived
 * type (`ctx.test`) once assigned to a separately-declared variable type.
 */
function createTestOnlyAuth(params: {
  db: typeof Db;
  schema: typeof Schema;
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

/**
 * T5 integration test — proves the `schema` wiring just added to the
 * `drizzleAdapter` in `./auth.ts` actually works against the real Postgres
 * from `docker compose` (T1's 4 auth tables, migrated in T4). No OAuth
 * roundtrip: Google/Notion aren't unit-testable, so a session is seeded
 * directly instead (architecture doc §5, T5 acceptance criteria).
 *
 * Requires a live Postgres reachable at `DATABASE_URL` (defaults below match
 * the docker-compose service from T1). Run with the compose stack up:
 *   docker compose up -d
 *   cd packages/auth && bun test
 *
 * Why a throwaway auxiliary `betterAuth()` instance instead of hand-signing
 * a cookie: better-auth signs the `session_token` cookie with HMAC-SHA256
 * over the auth secret (packages/better-auth/src/crypto/index.ts,
 * `makeSignature`), verified via Context7 against better-auth's source. That
 * signing helper is NOT part of the package's public export surface (its
 * `better-auth/crypto` subpath only re-exports password hashing — checked
 * against the installed better-auth@1.6.23's package.json `exports` map) so
 * reimplementing it by hand here would pin this test to an undocumented
 * internal that could change under us with no warning. better-auth instead
 * documents `testUtils()` (`better-auth/plugins`, confirmed present in the
 * installed 1.6.23 at node_modules/better-auth/dist/plugins/test-utils) for
 * exactly this: minting a validly-signed session for a given `userId`
 * without an OAuth roundtrip. Per better-auth's own docs, this plugin
 * belongs on a *test-only* auth instance, never the production one — so it
 * is constructed here only, sharing the exact same `db`, `schema`, `secret`,
 * and `baseURL` as the real `auth` from `./auth.ts`. Its `ctx.test.login`
 * writes the session row through that identical adapter/schema wiring (the
 * thing under test) and returns a `Headers` object the real `auth.api
 * .getSession` will accept, because both instances verify against the same
 * secret. The `user` and `account` rows are seeded with a plain, direct
 * `@ally/db` insert — no better-auth involved on that side at all.
 */
describe("@ally/auth session integration (real Postgres, T5)", () => {
  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let db: typeof Db;
  let schema: typeof Schema;
  let auth: typeof import("./auth").auth;
  let testCtx: BetterAuthTestContext;

  const seededUserId = crypto.randomUUID();
  const seededAccountId = crypto.randomUUID();
  const seededEmail = `t5-seed-${seededUserId}@example.test`;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= "postgres://user:password@localhost:5432/ally";
    process.env.BETTER_AUTH_SECRET ??= "t5-integration-test-secret-value-needs-32-chars";
    process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
    process.env.TRUSTED_ORIGINS ??= "http://localhost:5173";
    process.env.GOOGLE_CLIENT_ID ??= "dummy-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET ??= "dummy-google-client-secret";
    process.env.NOTION_CLIENT_ID ??= "dummy-notion-client-id";
    process.env.NOTION_CLIENT_SECRET ??= "dummy-notion-client-secret";

    ({ db, schema } = await import("@ally/db"));
    ({ auth } = await import("./auth"));

    // Direct seed — no better-auth involved. Proves the READ side
    // (auth.api.getSession, and the account-column assertions below) can
    // find rows that better-auth itself never wrote.
    await db.insert(schema.user).values({
      id: seededUserId,
      name: "T5 Integration Seed",
      email: seededEmail,
      emailVerified: true,
    });

    await db.insert(schema.account).values({
      id: seededAccountId,
      accountId: "google-sub-t5-seed",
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

  it("exposes the seeded account row with the correct provider/token columns", async () => {
    const row = await db.query.account.findFirst({
      where: (account, { eq }) => eq(account.id, seededAccountId),
    });

    expect(row?.providerId).toBe("google");
    expect(row?.accountId).toBe("google-sub-t5-seed");
    expect(row?.accessToken).toBe("seeded-access-token-value");
    expect(row?.userId).toBe(seededUserId);
  });

  it("reads a directly-seeded user through auth.api.getSession via a real signed session", async () => {
    const { headers, token } = await testCtx.test.login({ userId: seededUserId });

    const session = await auth.api.getSession({ headers });

    expect(session?.user.id).toBe(seededUserId);
    expect(session?.user.email).toBe(seededEmail);

    const sessionRow = await db.query.session.findFirst({
      where: (row, { eq }) => eq(row.token, token),
    });
    expect(sessionRow?.userId).toBe(seededUserId);
  });

  it("returns null when getSession is called without a session cookie", async () => {
    const session = await auth.api.getSession({ headers: new Headers() });

    expect(session).toBeNull();
  });
});
