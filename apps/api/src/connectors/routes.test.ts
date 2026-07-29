import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { testUtils } from "better-auth/plugins";
import { createDevSecretStore } from "@ally/connector-core";
import { eq } from "drizzle-orm";

import { db, schema } from "@ally/db";

import { app } from "../app";

/**
 * T9 — the connector-agnostic read/disconnect endpoints (candidates, list, disconnect), exercised
 * through the real production `app`. Same conventions as T7/T8's routes.test.ts: real Postgres,
 * real session (seeded `user` + better-auth `testUtils()` login), only Notion's own HTTP calls
 * (here: just `POST /v1/oauth/revoke`, for the disconnect endpoint) mocked via a
 * `globalThis.fetch` monkey-patch.
 *
 * Unlike T7/T8's suite, credentials are seeded directly via `createDevSecretStore` (T6) rather than
 * through a full OAuth callback round-trip — none of these three endpoints call `exchangeCode`, so
 * there's no need to exercise that path just to get a real, decryptable `connector_secret` row.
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

function mockNotionRevoke(status = 200) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ request_id: "req-123" }), { status })) as unknown as typeof fetch;
}

/**
 * URL-keyed scripted fetch for the `sync` tests below (moved here from
 * `connectors/notion/routes.test.ts` in the T9 sync-move refactor — same helper, same convention
 * of redeclaring per test file rather than sharing a test-util module, per this repo's existing
 * precedent — see that file's own comment on `createTestOnlyAuth`'s three-times duplication).
 */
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

describe("Connector-agnostic endpoints (T9)", () => {
  type TestOnlyAuth = ReturnType<typeof createTestOnlyAuth>;
  type BetterAuthTestContext = Awaited<TestOnlyAuth["$context"]>;

  let testCtx: BetterAuthTestContext;
  let notionConnectorId: string;

  const seededUserId = crypto.randomUUID();
  const seededEmail = `t9-seed-${seededUserId}@example.test`;
  const otherUserId = crypto.randomUUID();
  const otherEmail = `t9-other-${otherUserId}@example.test`;

  let activeUserConnectorId: string;
  let disconnectedUserConnectorId: string;
  let otherUsersConnectorId: string;

  async function createConnection(params: {
    userId: string;
    workspaceId: string;
    workspaceName?: string;
    disconnected?: boolean;
  }): Promise<string> {
    const [row] = await db
      .insert(schema.userConnector)
      .values({
        userId: params.userId,
        connectorId: notionConnectorId,
        credentialsRef: "secret://connector/placeholder",
        workspaceId: params.workspaceId,
        workspaceName: params.workspaceName ?? null,
        disconnectedAt: params.disconnected ? new Date() : null,
      })
      .returning({ id: schema.userConnector.id });
    const id = row!.id;

    const secretStore = createDevSecretStore({ db });
    const ref = await secretStore.put(id, { accessToken: `seed-access-token-${id}` });
    await db.update(schema.userConnector).set({ credentialsRef: ref }).where(eq(schema.userConnector.id, id));

    return id;
  }

  beforeAll(async () => {
    await db.insert(schema.user).values([
      { id: seededUserId, name: "T9 Seed", email: seededEmail, emailVerified: true },
      { id: otherUserId, name: "T9 Other", email: otherEmail, emailVerified: true },
    ]);

    const notionConnector = await db.query.connector.findFirst({
      where: (c, { eq: eqCol }) => eqCol(c.kind, "notion"),
    });
    if (!notionConnector) {
      throw new Error("T2 seed (connector kind=notion) not found — run `pnpm --filter @ally/db db:seed`");
    }
    notionConnectorId = notionConnector.id;

    activeUserConnectorId = await createConnection({
      userId: seededUserId,
      workspaceId: "workspace-t9-active",
      workspaceName: "T9 Active Workspace",
    });
    disconnectedUserConnectorId = await createConnection({
      userId: seededUserId,
      workspaceId: "workspace-t9-disconnected",
      workspaceName: "T9 Disconnected Workspace",
      disconnected: true,
    });
    otherUsersConnectorId = await createConnection({
      userId: otherUserId,
      workspaceId: "workspace-t9-other",
    });

    // Candidates fixture: one visible candidate, one already-imported (excluded), one soft-deleted
    // (excluded) — all under the active connection.
    await db.insert(schema.subject).values([
      {
        userId: seededUserId,
        userConnectorId: activeUserConnectorId,
        externalId: "t9-candidate",
        nodeType: "page",
        name: "Cálculo I",
        imported: false,
        deletedAt: null,
      },
      {
        userId: seededUserId,
        userConnectorId: activeUserConnectorId,
        externalId: "t9-already-imported",
        nodeType: "page",
        name: "Ya importada",
        imported: true,
        deletedAt: null,
      },
      {
        userId: seededUserId,
        userConnectorId: activeUserConnectorId,
        externalId: "t9-soft-deleted",
        nodeType: "page",
        name: "Ya no existe",
        imported: false,
        deletedAt: new Date(),
      },
    ]);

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
    await testCtx.test.deleteUser(seededUserId);
    await testCtx.test.deleteUser(otherUserId);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function authedRequest(path: string, init?: RequestInit) {
    // `headers` from better-auth's testUtils is a real `Headers` instance — spreading it into a
    // plain object (`{ ...headers }`) silently drops its entries (Headers isn't a plain
    // key/value object), which is why this passes it straight through instead of merging via
    // object-spread. None of this file's calls need to combine it with other custom headers.
    const { headers } = await testCtx.test.login({ userId: seededUserId });
    return app.request(path, { ...init, headers });
  }

  describe("GET /api/connectors/:userConnectorId/subjects/candidates", () => {
    it("401s without a session", async () => {
      const res = await app.request(`/api/connectors/${activeUserConnectorId}/subjects/candidates`);
      expect(res.status).toBe(401);
    });

    it("returns only imported=false, deleted_at IS NULL candidates for the connection", async () => {
      const res = await authedRequest(`/api/connectors/${activeUserConnectorId}/subjects/candidates`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as { candidates: Array<{ externalId: string; title: string | null }> };
      expect(body.candidates).toHaveLength(1);
      expect(body.candidates[0]!.externalId).toBe("t9-candidate");
      expect(body.candidates[0]!.title).toBe("Cálculo I");
    });

    it("still returns candidates for a disconnected connection (read-only, not gated on active state)", async () => {
      const res = await authedRequest(
        `/api/connectors/${disconnectedUserConnectorId}/subjects/candidates`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { candidates: unknown[] };
      expect(body.candidates).toEqual([]);
    });

    it("404s for a connection owned by someone else", async () => {
      const res = await authedRequest(`/api/connectors/${otherUsersConnectorId}/subjects/candidates`);
      expect(res.status).toBe(404);
    });

    it("404s for a nonexistent connection id", async () => {
      const res = await authedRequest(`/api/connectors/${crypto.randomUUID()}/subjects/candidates`);
      expect(res.status).toBe(404);
    });

    it("404s (not 500) for a malformed connection id", async () => {
      const res = await authedRequest("/api/connectors/not-a-uuid/subjects/candidates");
      expect(res.status).toBe(404);
    });
  });

  describe("GET /api/connectors", () => {
    it("401s without a session", async () => {
      const res = await app.request("/api/connectors");
      expect(res.status).toBe(401);
    });

    it("returns a bare array with both active and disconnected connections, correct kind, and no leakage from other users", async () => {
      const res = await authedRequest("/api/connectors");
      expect(res.status).toBe(200);

      const body = (await res.json()) as Array<{
        id: string;
        kind: string;
        workspaceName: string | null;
        disconnectedAt: string | null;
      }>;
      expect(Array.isArray(body)).toBe(true);

      const ids = body.map((c) => c.id);
      expect(ids).toContain(activeUserConnectorId);
      expect(ids).toContain(disconnectedUserConnectorId);
      expect(ids).not.toContain(otherUsersConnectorId);

      const active = body.find((c) => c.id === activeUserConnectorId)!;
      expect(active.kind).toBe("notion");
      expect(active.workspaceName).toBe("T9 Active Workspace");
      expect(active.disconnectedAt).toBeNull();

      const disconnected = body.find((c) => c.id === disconnectedUserConnectorId)!;
      expect(disconnected.disconnectedAt).not.toBeNull();
      expect(typeof disconnected.disconnectedAt).toBe("string");
    });
  });

  describe("DELETE /api/connectors/:userConnectorId", () => {
    it("401s without a session", async () => {
      const res = await app.request(`/api/connectors/${activeUserConnectorId}`, { method: "DELETE" });
      expect(res.status).toBe(401);
    });

    it("404s for a connection owned by someone else", async () => {
      mockNotionRevoke(200);
      const res = await authedRequest(`/api/connectors/${otherUsersConnectorId}`, { method: "DELETE" });
      expect(res.status).toBe(404);
    });

    it("404s for a nonexistent connection id", async () => {
      const res = await authedRequest(`/api/connectors/${crypto.randomUUID()}`, { method: "DELETE" });
      expect(res.status).toBe(404);
    });

    it("soft-disconnects: sets disconnected_at, no physical delete, connector_secret is removed", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-delete-1" });
      mockNotionRevoke(200);

      const res = await authedRequest(`/api/connectors/${id}`, { method: "DELETE" });
      expect(res.status).toBe(200);

      const row = await db.query.userConnector.findFirst({
        where: (uc, { eq: eqCol }) => eqCol(uc.id, id),
      });
      expect(row).toBeDefined(); // still exists — soft, not physical
      expect(row!.disconnectedAt).not.toBeNull();

      const secretRows = await db
        .select()
        .from(schema.connectorSecret)
        .where(eq(schema.connectorSecret.userConnectorId, id));
      expect(secretRows).toHaveLength(0);
    });

    it("a revoke failure does NOT block the disconnect (best-effort)", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-delete-2" });
      mockNotionRevoke(500);

      const res = await authedRequest(`/api/connectors/${id}`, { method: "DELETE" });
      expect(res.status).toBe(200);

      const row = await db.query.userConnector.findFirst({
        where: (uc, { eq: eqCol }) => eqCol(uc.id, id),
      });
      expect(row!.disconnectedAt).not.toBeNull();
    });

    it("a disconnected connection now shows up as disconnected in GET /api/connectors", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-delete-3" });
      mockNotionRevoke(200);
      await authedRequest(`/api/connectors/${id}`, { method: "DELETE" });

      const res = await authedRequest("/api/connectors");
      const body = (await res.json()) as Array<{ id: string; disconnectedAt: string | null }>;
      expect(body.find((c) => c.id === id)?.disconnectedAt).not.toBeNull();
    });

    it("404s (not 500) for a malformed connection id", async () => {
      const res = await authedRequest("/api/connectors/not-a-uuid", { method: "DELETE" });
      expect(res.status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /:userConnectorId/sync — moved here from
  // apps/api/src/connectors/notion/routes.ts (T8) during the T9 sync-move
  // refactor: sync is a connector-agnostic operation on a user_connector (it
  // dispatches to a Connector implementation via ../registry.ts's
  // resolveConnector, it isn't Notion-specific itself), so it belongs on this
  // generic router at the path arch §5.1 always specified
  // (`/api/connectors/:userConnectorId/sync`), not under `/notion/`. Test
  // cases are unchanged from T8 — only the request path changed
  // (`/api/connectors/notion/:id/sync` -> `/api/connectors/:id/sync`) and the
  // credential-seeding approach (this file's existing `createConnection`
  // helper, direct via SecretStore, instead of a full OAuth callback
  // round-trip — sync never calls exchangeCode, so there's nothing gained by
  // going through callback just to seed a decryptable connector_secret row).
  // ---------------------------------------------------------------------------
  describe("POST /:userConnectorId/sync", () => {
    async function sync(id: string) {
      const { headers } = await testCtx.test.login({ userId: seededUserId });
      return app.request(`/api/connectors/${id}/sync`, { method: "POST", headers });
    }

    it("discovers a 2-page top-level Search result and persists the materias", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-1" });
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "page",
                  id: "t9-sync-page-1",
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
                  id: "t9-sync-page-2",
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

      const res = await sync(id);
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
        where: (s, { eq: eqCol }) => eqCol(s.userConnectorId, id),
      });
      expect(rows.map((r) => r.externalId).sort()).toEqual(["t9-sync-page-1", "t9-sync-page-2"]);
      expect(rows.every((r) => r.deletedAt === null)).toBe(true);
    });

    it("expands a top-level database's rows as materia subject rows (nodeType=database)", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-2" });
      const dsId = "t9-sync-ds-1";
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "data_source",
                  id: dsId,
                  parent: { type: "database_id", database_id: "t9-sync-db-1" },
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
                  id: "t9-sync-row-1",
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

      const res = await sync(id);
      expect(res.status).toBe(200);

      const row = await db.query.subject.findFirst({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-row-1"),
      });
      expect(row?.nodeType).toBe("database");
      expect(row?.externalParentId).toBe(dsId);
      expect(row?.name).toBe("Química I");
    });

    it("re-sync is idempotent — the same discovery run twice never duplicates rows", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-3" });
      const search = () =>
        mockNotionApi({
          [SEARCH_URL]: [
            {
              body: {
                results: [
                  {
                    object: "page",
                    id: "t9-sync-idempotent-page",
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
      await sync(id);
      search();
      const secondRes = await sync(id);
      expect(secondRes.status).toBe(200);

      const rows = await db.query.subject.findMany({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-idempotent-page"),
      });
      expect(rows).toHaveLength(1);
    });

    it("soft-deletes a materia that vanished on the next sync, then revives it if it reappears", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-4" });
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "page",
                  id: "t9-sync-vanishing-page",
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
      await sync(id);

      let row = await db.query.subject.findFirst({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-vanishing-page"),
      });
      expect(row?.deletedAt).toBeNull();

      // Second sync: the page no longer appears in Search.
      mockNotionApi({ [SEARCH_URL]: [emptySearchPage] });
      const secondRes = await sync(id);
      const secondBody = (await secondRes.json()) as { subjectsDeleted: number };
      expect(secondBody.subjectsDeleted).toBe(1);

      row = await db.query.subject.findFirst({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-vanishing-page"),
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
                  id: "t9-sync-vanishing-page",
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
      await sync(id);

      const revivedRows = await db.query.subject.findMany({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-vanishing-page"),
      });
      expect(revivedRows).toHaveLength(1);
      expect(revivedRows[0]!.deletedAt).toBeNull();
      expect(revivedRows[0]!.name).toBe("Volvió");
    });

    it("falls back to the Untitled name when Notion reports no title text", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-5" });
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "page",
                  id: "t9-sync-no-title-page",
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

      await sync(id);

      const row = await db.query.subject.findFirst({
        where: (s, { eq: eqCol }) => eqCol(s.externalId, "t9-sync-no-title-page"),
      });
      expect(row?.name).toBe("Untitled");
    });

    it("surfaces a possiblyNested warning without failing the sync", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-6" });
      mockNotionApi({
        [SEARCH_URL]: [
          {
            body: {
              results: [
                {
                  object: "page",
                  id: "t9-sync-facultad",
                  parent: { type: "workspace", workspace: true },
                  properties: { title: titleProp("Facultad") },
                },
                {
                  object: "page",
                  id: "t9-sync-child-a",
                  parent: { type: "page_id", page_id: "t9-sync-facultad" },
                  properties: { title: titleProp("A") },
                },
                {
                  object: "page",
                  id: "t9-sync-child-b",
                  parent: { type: "page_id", page_id: "t9-sync-facultad" },
                  properties: { title: titleProp("B") },
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          },
        ],
      });

      const res = await sync(id);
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

    it("404s syncing an already-disconnected connection", async () => {
      const res = await sync(disconnectedUserConnectorId);
      expect(res.status).toBe(404);
    });

    it("401s without a session, same as every other route behind requireAuth", async () => {
      const id = await createConnection({ userId: seededUserId, workspaceId: "workspace-t9-sync-7" });
      const res = await app.request(`/api/connectors/${id}/sync`, { method: "POST" });
      expect(res.status).toBe(401);
    });
  });
});
