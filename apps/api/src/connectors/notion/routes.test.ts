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

// ---------------------------------------------------------------------------
// POST /:userConnectorId/sync (T8) — discovery persisted through the real
// production `app`, same conventions as the T7 block above (real Postgres,
// real session, only Notion's HTTP calls mocked). Separate top-level describe
// (own seed data) rather than folding into the T7 block above, since it
// exercises a different endpoint with a materially different setup (needs an
// already-connected `user_connector` + `connector_secret`, not just a
// session).
// ---------------------------------------------------------------------------

/** Same URL-keyed scripted-fetch idea as client.test.ts's `createScriptedFetch`, redeclared here
 * rather than shared — this repo's existing test files each define their own fixtures/helpers
 * inline (e.g. `createTestOnlyAuth` above is duplicated the same way across session.test.ts,
 * me.test.ts, and this file), so this follows that established convention instead of introducing
 * a shared test-util module. */
function mockNotionApi(
  script: Record<string, Array<{ status?: number; body: unknown; headers?: Record<string, string> }>>,
) {
  const queues = new Map(Object.entries(script).map(([url, entries]) => [url, [...entries]]));

  globalThis.fetch = (async (url: string | URL | Request) => {
    const key = url.toString();
    const queue = queues.get(key);
    const next = queue?.shift();
    if (!next) {
      throw new Error(`mockNotionApi: no more scripted responses for ${key}`);
    }
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers });
  }) as unknown as typeof fetch;
}

function titleProp(text: string) {
  return { id: "title", type: "title", title: [{ plain_text: text }] };
}

const SEARCH_URL = "https://api.notion.com/v1/search";
const emptySearchPage = { body: { results: [], has_more: false, next_cursor: null } };

describe("POST /:userConnectorId/sync (T8)", () => {
  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let testCtx: BetterAuthTestContext;
  let notionConnectorId: string;
  let userConnectorId: string;
  let otherUsersConnectorId: string;

  const seededUserId = crypto.randomUUID();
  const seededEmail = `t8-seed-${seededUserId}@example.test`;
  const otherUserId = crypto.randomUUID();
  const otherEmail = `t8-other-${otherUserId}@example.test`;

  beforeAll(async () => {
    await db.insert(schema.user).values([
      { id: seededUserId, name: "T8 Seed", email: seededEmail, emailVerified: true },
      { id: otherUserId, name: "T8 Other", email: otherEmail, emailVerified: true },
    ]);

    const notionConnector = await db.query.connector.findFirst({
      where: (connectorTable, { eq: eqCol }) => eqCol(connectorTable.kind, "notion"),
    });
    if (!notionConnector) {
      throw new Error("T2 seed (connector kind=notion) not found — run `pnpm --filter @ally/db db:seed`");
    }
    notionConnectorId = notionConnector.id;

    // A connection owned by someone else — proves ownership is actually enforced, not just
    // "any nonexistent id 404s". A placeholder credentialsRef is fine here: the ownership check
    // must 404 before ever touching credentials, so no test exercises this row's secret.
    const [otherRow] = await db
      .insert(schema.userConnector)
      .values({
        userId: otherUserId,
        connectorId: notionConnectorId,
        credentialsRef: "secret://connector/placeholder-other",
        workspaceId: "workspace-t8-other",
      })
      .returning({ id: schema.userConnector.id });
    otherUsersConnectorId = otherRow!.id;

    // Seed real (encrypted) credentials for userConnectorId via the actual OAuth callback path —
    // simplest way to get a genuinely-decryptable connector_secret row without reaching into
    // @ally/connector-core's internals from this test file.
    const testOnlyAuth = createTestOnlyAuth({
      db,
      schema,
      secret: process.env.BETTER_AUTH_SECRET!,
      baseURL: process.env.BETTER_AUTH_URL!,
    });
    testCtx = await testOnlyAuth.$context;

    const { headers: loginHeaders } = await testCtx.test.login({ userId: seededUserId });
    mockNotionTokenResponse({
      access_token: "t8-seed-access-token",
      workspace_id: "workspace-t8-seeded-via-callback",
      workspace_name: "T8 Seeded Workspace",
    });
    const state = signState({ userId: seededUserId, secret: process.env.BETTER_AUTH_SECRET! });
    await app.request(
      `/api/connectors/notion/callback?code=seed-code&state=${encodeURIComponent(state)}`,
      { headers: loginHeaders },
    );
    // Resolve the user_connector the callback just created (real credentials_ref, real
    // connector_secret ciphertext) — this is the row every sync test below targets.
    const seededUserConnector = await db.query.userConnector.findFirst({
      where: (uc, { and: andCol, eq: eqCol }) =>
        andCol(eqCol(uc.userId, seededUserId), eqCol(uc.workspaceId, "workspace-t8-seeded-via-callback")),
    });
    userConnectorId = seededUserConnector!.id;
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await testCtx.test.deleteUser(seededUserId);
    await testCtx.test.deleteUser(otherUserId);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function sync(id: string) {
    const { headers } = await testCtx.test.login({ userId: seededUserId });
    return app.request(`/api/connectors/notion/${id}/sync`, { method: "POST", headers });
  }

  it("discovers a 2-page top-level Search result and persists the materias", async () => {
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-page-1",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Cálculo I") },
              },
            ],
            has_more: true,
            next_cursor: "cursor-2",
          },
        },
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-page-2",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Física II") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const res = await sync(userConnectorId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      topLevelSeen: number;
      subjectsUpserted: number;
      subjectsDeleted: number;
      warnings: string[];
    };
    expect(body.topLevelSeen).toBe(2);
    expect(body.subjectsUpserted).toBe(2);
    expect(body.subjectsDeleted).toBe(0);

    const rows = await db.query.subject.findMany({
      where: (s, { eq: eqCol }) => eqCol(s.userConnectorId, userConnectorId),
    });
    expect(rows.map((r) => r.externalId).sort()).toEqual(["t8-page-1", "t8-page-2"]);
    expect(rows.every((r) => r.deletedAt === null)).toBe(true);
  });

  it("expands a top-level database's rows as materia subject rows (nodeType=database)", async () => {
    const dsId = "t8-ds-1";
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "data_source",
                id: dsId,
                parent: { type: "database_id", database_id: "t8-db-1" },
                database_parent: { type: "workspace", workspace: true },
                title: [{ plain_text: "Materias" }],
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
      [`https://api.notion.com/v1/data_sources/${dsId}/query`]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-row-1",
                parent: { type: "data_source_id", data_source_id: dsId },
                properties: { Name: titleProp("Química I") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const res = await sync(userConnectorId);
    expect(res.status).toBe(200);

    const row = await db.query.subject.findFirst({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-row-1"),
    });
    expect(row?.nodeType).toBe("database");
    expect(row?.externalParentId).toBe(dsId);
    expect(row?.name).toBe("Química I");
  });

  it("re-sync is idempotent — the same discovery run twice never duplicates rows", async () => {
    const search = () =>
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "page",
                  id: "t8-idempotent-page",
                  parent: { type: "workspace", workspace: true },
                  properties: { title: titleProp("Estable") },
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          },
        ],
      });

    search();
    await sync(userConnectorId);
    search();
    const secondRes = await sync(userConnectorId);
    expect(secondRes.status).toBe(200);

    const rows = await db.query.subject.findMany({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-idempotent-page"),
    });
    expect(rows).toHaveLength(1);
  });

  it("soft-deletes a materia that vanished on the next sync, then revives it if it reappears", async () => {
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-vanishing-page",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Va a desaparecer") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });
    await sync(userConnectorId);

    let row = await db.query.subject.findFirst({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-vanishing-page"),
    });
    expect(row?.deletedAt).toBeNull();

    // Second sync: the page no longer appears in Search.
    mockNotionApi({ [SEARCH_URL]: [emptySearchPage] });
    const secondRes = await sync(userConnectorId);
    const secondBody = (await secondRes.json()) as { subjectsDeleted: number };
    expect(secondBody.subjectsDeleted).toBe(1);

    row = await db.query.subject.findFirst({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-vanishing-page"),
    });
    expect(row?.deletedAt).not.toBeNull();

    // Third sync: it reappears — revived (deletedAt back to null), not duplicated.
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-vanishing-page",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Volvió") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });
    await sync(userConnectorId);

    const revivedRows = await db.query.subject.findMany({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-vanishing-page"),
    });
    expect(revivedRows).toHaveLength(1);
    expect(revivedRows[0]!.deletedAt).toBeNull();
    expect(revivedRows[0]!.name).toBe("Volvió");
  });

  it("falls back to the Untitled name when Notion reports no title text", async () => {
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-no-title-page",
                parent: { type: "workspace", workspace: true },
                properties: { title: { id: "title", type: "title", title: [] } },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    await sync(userConnectorId);

    const row = await db.query.subject.findFirst({
      where: (s, { eq: eqCol }) => eqCol(s.externalId, "t8-no-title-page"),
    });
    expect(row?.name).toBe("Untitled");
  });

  it("surfaces a possiblyNested warning without failing the sync", async () => {
    mockNotionApi({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "t8-facultad",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Facultad") },
              },
              {
                object: "page",
                id: "t8-child-a",
                parent: { type: "page_id", page_id: "t8-facultad" },
                properties: { title: titleProp("A") },
              },
              {
                object: "page",
                id: "t8-child-b",
                parent: { type: "page_id", page_id: "t8-facultad" },
                properties: { title: titleProp("B") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const res = await sync(userConnectorId);
    const body = (await res.json()) as { warnings: string[] };
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain("Facultad");
  });

  it("404s when syncing a user_connector that belongs to someone else", async () => {
    mockNotionApi({ [SEARCH_URL]: [emptySearchPage] });
    const res = await sync(otherUsersConnectorId);
    expect(res.status).toBe(404);
  });

  it("404s when syncing a user_connector id that doesn't exist", async () => {
    const res = await sync(crypto.randomUUID());
    expect(res.status).toBe(404);
  });

  it("404s (not a 500) on a malformed userConnectorId instead of a raw DB type error", async () => {
    const res = await sync("not-a-uuid");
    expect(res.status).toBe(404);
  });

  it("401s without a session, same as every other route behind requireAuth", async () => {
    const res = await app.request(`/api/connectors/notion/${userConnectorId}/sync`, { method: "POST" });
    expect(res.status).toBe(401);
  });
});
