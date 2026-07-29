import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { testUtils } from "better-auth/plugins";
import { eq } from "drizzle-orm";

import { db, schema } from "@ally/db";

import { app } from "../../app";
import { signState } from "./state";

/**
 * T7 — Notion connector OAuth endpoints, exercised through the real production `app`
 * (apps/api/src/app.ts), same style as routes/me.test.ts: a seeded user + a validly-signed
 * session cookie minted via better-auth's `testUtils()` plugin (no OAuth roundtrip for the LOGIN
 * side — that's a separate concern from what's under test here, see D3).
 *
 * The only thing mocked is Notion's own HTTP call (`POST /v1/oauth/token`) — `client.ts`'s
 * `createNotionConnector` defaults its `fetchFn` to the global `fetch`, and `routes.ts` never
 * overrides that default, so monkey-patching `globalThis.fetch` for the duration of a test is
 * exactly the seam that reaches the real code path without a real network call. Everything else —
 * the session, `requireAuth`, the DB reads/writes (`connector`/`user_connector`/`connector_secret`),
 * and the real `AesGcmSecretStore` encryption — is real, matching the established convention in
 * this slice (T3/T4/T6 all test against real Postgres; only external network calls are faked).
 *
 * Requires a live Postgres (docker compose) with T2/T3/T4 migrated + the T2 seed
 * (`connector` kind='notion') already run, and `apps/api/.env` populated (T7's new vars:
 * NOTION_CONNECTOR_CLIENT_ID/SECRET/REDIRECT_URI, plus CONNECTOR_SECRET_KEY for the SecretStore).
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

const originalFetch = globalThis.fetch;

function mockNotionTokenResponse(body: unknown, status = 200) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("Notion connector OAuth endpoints (T7)", () => {
  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let testCtx: BetterAuthTestContext;
  let notionConnectorId: string;

  const seededUserId = crypto.randomUUID();
  const seededEmail = `t7-seed-${seededUserId}@example.test`;

  // A second seeded user proves the "state signed for someone else" rejection isn't just
  // rejecting an arbitrary/garbage userId.
  const otherUserId = crypto.randomUUID();
  const otherEmail = `t7-other-${otherUserId}@example.test`;

  beforeAll(async () => {
    await db.insert(schema.user).values([
      { id: seededUserId, name: "T7 Seed", email: seededEmail, emailVerified: true },
      { id: otherUserId, name: "T7 Other", email: otherEmail, emailVerified: true },
    ]);

    const notionConnector = await db.query.connector.findFirst({
      where: (connectorTable, { eq: eqCol }) => eqCol(connectorTable.kind, "notion"),
    });
    if (!notionConnector) {
      throw new Error("T2 seed (connector kind=notion) not found — run `pnpm --filter @ally/db db:seed`");
    }
    notionConnectorId = notionConnector.id;

    const testOnlyAuth = createTestOnlyAuth({
      db,
      schema,
      secret: process.env.BETTER_AUTH_SECRET!,
      baseURL: process.env.BETTER_AUTH_URL!,
    });
    testCtx = await testOnlyAuth.$context;
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    // ON DELETE CASCADE (user -> user_connector -> connector_secret, T3/T4) removes every
    // connector row this suite created, for both seeded users.
    await testCtx.test.deleteUser(seededUserId);
    await testCtx.test.deleteUser(otherUserId);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("GET /connect", () => {
    it("returns 401 without a session cookie", async () => {
      const res = await app.request("/api/connectors/notion/connect", { redirect: "manual" });

      expect(res.status).toBe(401);
    });

    it("returns 302 to the Notion authorize URL with a state param bound to the session's userId", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      const res = await app.request("/api/connectors/notion/connect", {
        headers,
        redirect: "manual",
      });

      expect(res.status).toBe(302);
      const location = res.headers.get("location");
      expect(location).toBeTruthy();

      const url = new URL(location!);
      expect(url.origin + url.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
      expect(url.searchParams.get("owner")).toBe("user");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("state")).toBeTruthy();
    });
  });

  describe("GET /callback", () => {
    it("returns 401 without a session cookie", async () => {
      const res = await app.request("/api/connectors/notion/callback?code=whatever&state=whatever");

      expect(res.status).toBe(401);
    });

    it("error=access_denied creates no rows and doesn't touch Notion", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      const res = await app.request(
        "/api/connectors/notion/callback?error=access_denied",
        { headers },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ status: "cancelled" });

      const rows = await db.query.userConnector.findMany({
        where: (uc, { eq: eqCol }) => eqCol(uc.userId, seededUserId),
      });
      expect(rows).toHaveLength(0);
    });

    it("400s on a missing state", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      const res = await app.request("/api/connectors/notion/callback?code=abc", { headers });

      expect(res.status).toBe(400);
    });

    it("400s on a malformed (non-HMAC-shaped) state", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      const res = await app.request(
        "/api/connectors/notion/callback?code=abc&state=not-a-real-state",
        { headers },
      );

      expect(res.status).toBe(400);
    });

    it("400s on a state signed with the wrong secret", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });
      const badState = signState({ userId: seededUserId, secret: "some-other-secret-entirely" });

      const res = await app.request(
        `/api/connectors/notion/callback?code=abc&state=${encodeURIComponent(badState)}`,
        { headers },
      );

      expect(res.status).toBe(400);
    });

    it("400s when the state's userId doesn't match the current session (bound to someone else)", async () => {
      // Signed correctly (real secret), but for otherUserId — then presented under seededUserId's
      // own session cookie.
      const stateForOtherUser = signState({
        userId: otherUserId,
        secret: process.env.BETTER_AUTH_SECRET!,
      });
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      const res = await app.request(
        `/api/connectors/notion/callback?code=abc&state=${encodeURIComponent(stateForOtherUser)}`,
        { headers },
      );

      expect(res.status).toBe(400);

      const rows = await db.query.userConnector.findMany({
        where: (uc, { eq: eqCol }) => eqCol(uc.userId, otherUserId),
      });
      expect(rows).toHaveLength(0);
    });

    it("a valid code creates user_connector + connector_secret without leaking the token", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });
      const state = signState({ userId: seededUserId, secret: process.env.BETTER_AUTH_SECRET! });

      const fakeAccessToken = "t7-fake-access-token-do-not-leak-me";
      const fakeRefreshToken = "t7-fake-refresh-token-do-not-leak-me";
      mockNotionTokenResponse({
        access_token: fakeAccessToken,
        refresh_token: fakeRefreshToken,
        workspace_id: "workspace-t7-valid",
        workspace_name: "T7 Valid Workspace",
        bot_id: "bot-t7",
      });

      const res = await app.request(
        `/api/connectors/notion/callback?code=good-code&state=${encodeURIComponent(state)}`,
        { headers },
      );

      const rawBody = await res.text();
      expect(res.status).toBe(200);
      expect(rawBody).not.toContain(fakeAccessToken);
      expect(rawBody).not.toContain(fakeRefreshToken);

      const userConnectorRow = await db.query.userConnector.findFirst({
        where: (uc, { and: andCol, eq: eqCol }) =>
          andCol(eqCol(uc.userId, seededUserId), eqCol(uc.workspaceId, "workspace-t7-valid")),
      });
      expect(userConnectorRow).toBeDefined();
      expect(userConnectorRow!.workspaceName).toBe("T7 Valid Workspace");
      expect(userConnectorRow!.credentialsRef).toMatch(/^secret:\/\/connector\/[0-9a-f-]{36}$/);
      expect(userConnectorRow!.disconnectedAt).toBeNull();

      const secretRow = await db.query.connectorSecret.findFirst({
        where: (cs, { eq: eqCol }) => eqCol(cs.userConnectorId, userConnectorRow!.id),
      });
      expect(secretRow).toBeDefined();
      expect(secretRow!.ciphertext).not.toContain(fakeAccessToken);
      expect(secretRow!.ciphertext).not.toContain(fakeRefreshToken);
    });

    it("re-authorizing the same active workspace updates the existing row instead of creating a second one", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });

      mockNotionTokenResponse({
        access_token: "t7-first-token",
        workspace_id: "workspace-t7-reconnect",
        workspace_name: "T7 Reconnect Workspace",
        bot_id: "bot-t7",
      });
      const firstState = signState({ userId: seededUserId, secret: process.env.BETTER_AUTH_SECRET! });
      const firstRes = await app.request(
        `/api/connectors/notion/callback?code=first-code&state=${encodeURIComponent(firstState)}`,
        { headers },
      );
      expect(firstRes.status).toBe(200);

      mockNotionTokenResponse({
        access_token: "t7-second-token-rotated",
        workspace_id: "workspace-t7-reconnect",
        workspace_name: "T7 Reconnect Workspace Renamed",
        bot_id: "bot-t7",
      });
      const secondState = signState({ userId: seededUserId, secret: process.env.BETTER_AUTH_SECRET! });
      const secondRes = await app.request(
        `/api/connectors/notion/callback?code=second-code&state=${encodeURIComponent(secondState)}`,
        { headers },
      );
      expect(secondRes.status).toBe(200);

      const rows = await db.query.userConnector.findMany({
        where: (uc, { and: andCol, eq: eqCol }) =>
          andCol(eqCol(uc.userId, seededUserId), eqCol(uc.workspaceId, "workspace-t7-reconnect")),
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.workspaceName).toBe("T7 Reconnect Workspace Renamed");

      const secretRows = await db
        .select()
        .from(schema.connectorSecret)
        .where(eq(schema.connectorSecret.userConnectorId, rows[0]!.id));
      expect(secretRows).toHaveLength(1);
    });

    it("a non-2xx token exchange fails clearly and never reaches the DB-writing transaction", async () => {
      const { headers } = await testCtx.test.login({ userId: seededUserId });
      const state = signState({ userId: seededUserId, secret: process.env.BETTER_AUTH_SECRET! });

      mockNotionTokenResponse({ error: "invalid_grant" }, 400);

      const rowCountBefore = (
        await db.query.userConnector.findMany({
          where: (uc, { eq: eqCol }) => eqCol(uc.userId, seededUserId),
        })
      ).length;

      const res = await app.request(
        `/api/connectors/notion/callback?code=bad-code&state=${encodeURIComponent(state)}`,
        { headers },
      );

      expect(res.status).toBeGreaterThanOrEqual(400);

      const rowCountAfter = (
        await db.query.userConnector.findMany({
          where: (uc, { eq: eqCol }) => eqCol(uc.userId, seededUserId),
        })
      ).length;
      expect(rowCountAfter).toBe(rowCountBefore);
    });
  });
});

