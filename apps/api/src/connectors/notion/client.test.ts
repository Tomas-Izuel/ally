import { describe, expect, it } from "bun:test";

import { createNotionConnector } from "./client";

const clientId = "test-connector-client-id";
const clientSecret = "test-connector-client-secret-do-not-leak-me";

function fakeFetchResponse(body: unknown, init?: { ok?: boolean; status?: number }) {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? (init?.ok === false ? 400 : 200),
  });
}

describe("createNotionConnector — buildAuthorizationUrl", () => {
  it("builds the Notion authorize URL with owner=user, client_id, redirect_uri, response_type, state", () => {
    const connector = createNotionConnector({ clientId, clientSecret });

    const url = new URL(
      connector.buildAuthorizationUrl({
        state: "signed-state-value",
        redirectUri: "http://localhost:3000/api/connectors/notion/callback",
      }),
    );

    expect(url.origin + url.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(url.searchParams.get("owner")).toBe("user");
    expect(url.searchParams.get("client_id")).toBe(clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/connectors/notion/callback",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("signed-state-value");
  });

  it("kind is notion", () => {
    const connector = createNotionConnector({ clientId, clientSecret });
    expect(connector.kind).toBe("notion");
  });
});

describe("createNotionConnector — exchangeCode", () => {
  it("POSTs to the token endpoint with Basic auth + Notion-Version header + the documented body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = url.toString();
      capturedInit = init;
      return fakeFetchResponse({
        access_token: "notion-access-token-value",
        refresh_token: "notion-refresh-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });
    };

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(capturedUrl).toBe("https://api.notion.com/v1/oauth/token");
    expect(capturedInit?.method).toBe("POST");

    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("Authorization")).toBe(
      `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    );
    expect(headers.get("Notion-Version")).toBe("2026-03-11");
    expect(headers.get("Content-Type")).toBe("application/json");

    const body = JSON.parse(capturedInit?.body as string);
    expect(body).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-value",
      redirect_uri: "http://localhost:3000/api/connectors/notion/callback",
    });
  });

  it("maps a successful token response to ConnectorCredentials", async () => {
    const fetchFn = async () =>
      fakeFetchResponse({
        access_token: "notion-access-token-value",
        refresh_token: "notion-refresh-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    const credentials = await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(credentials.accessToken).toBe("notion-access-token-value");
    expect(credentials.refreshToken).toBe("notion-refresh-token-value");
    expect(credentials.workspaceId).toBe("workspace-abc");
    expect(credentials.workspaceName).toBe("Test Workspace");
    expect(credentials.raw?.bot_id).toBe("bot-abc");
  });

  it("handles a response with no refresh_token (nullable per Notion's docs)", async () => {
    const fetchFn = async () =>
      fakeFetchResponse({
        access_token: "notion-access-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    const credentials = await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(credentials.accessToken).toBe("notion-access-token-value");
    expect(credentials.refreshToken).toBeUndefined();
  });

  it("throws a clear, non-leaking error when the token endpoint responds with a non-2xx status", async () => {
    const fetchFn = async () => fakeFetchResponse({ error: "invalid_grant" }, { status: 400 });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    let thrown: unknown;
    try {
      await connector.exchangeCode({
        code: "bad-code",
        redirectUri: "http://localhost:3000/api/connectors/notion/callback",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("400");
    expect(message).not.toContain(clientSecret);
  });
});

describe("createNotionConnector — refresh (stubbed, T7 scope)", () => {
  it("throws (rotation policy is an open product decision, not implemented yet)", async () => {
    const connector = createNotionConnector({ clientId, clientSecret });

    await expect(
      connector.refresh?.({
        accessToken: "access",
        refreshToken: "refresh",
      }),
    ).rejects.toThrow();
  });
});

describe("createNotionConnector — revoke (T9)", () => {
  it("POSTs to the revoke endpoint with Basic auth + Notion-Version + the documented body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = url.toString();
      capturedInit = init;
      return fakeFetchResponse({ request_id: "req-123" });
    };

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    await connector.revoke?.({ accessToken: "token-to-revoke" });

    expect(capturedUrl).toBe("https://api.notion.com/v1/oauth/revoke");
    expect(capturedInit?.method).toBe("POST");

    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("Authorization")).toBe(
      `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    );
    expect(headers.get("Notion-Version")).toBe("2026-03-11");

    const body = JSON.parse(capturedInit?.body as string);
    expect(body).toEqual({ token: "token-to-revoke" });
  });

  it("throws a clear, non-leaking error when the revoke endpoint responds with a non-2xx status", async () => {
    const fetchFn = async () => fakeFetchResponse({ error: "invalid_token" }, { status: 400 });
    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    let thrown: unknown;
    try {
      await connector.revoke?.({ accessToken: "token-to-revoke" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("400");
    expect(message).not.toContain(clientSecret);
    expect(message).not.toContain("token-to-revoke");
  });
});

// ---------------------------------------------------------------------------
// listTopLevel (T8) — real Notion Search + data_source expansion, mocked via
// a scripted fetchFn keyed by exact URL. Verified against Context7
// (developers.notion.com) for: POST /v1/search's paginated shape
// (results/has_more/next_cursor, start_cursor/page_size request params); the
// post-2025-09-03 model where a shared "database" surfaces in Search as a
// `data_source` object (parent.database_id + a convenience
// `database_parent` pointing at the database's own parent — used here to
// detect top-level without a second lookup); POST
// /v1/data_sources/{id}/query for expanding rows; and the real page-title
// shape (properties.<name>.title[0].plain_text — the property NAME varies,
// only its `type: "title"` is guaranteed).
// ---------------------------------------------------------------------------

/** Minimal fake fetch keyed by exact URL — each call pops the next queued response for that URL. */
function createScriptedFetch(script: Record<string, Array<{ status?: number; body: unknown; headers?: Record<string, string> }>>) {
  const queues = new Map(Object.entries(script).map(([url, entries]) => [url, [...entries]]));
  const calls: Array<{ url: string; body: unknown }> = [];

  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    const key = url.toString();
    calls.push({ url: key, body: init?.body ? JSON.parse(init.body as string) : undefined });

    const queue = queues.get(key);
    const next = queue?.shift();
    if (!next) {
      throw new Error(`createScriptedFetch: no more scripted responses for ${key}`);
    }
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: next.headers,
    });
  };

  return { fetchFn, calls };
}

function titleProp(text: string) {
  return { id: "title", type: "title", title: [{ plain_text: text }] };
}

const SEARCH_URL = "https://api.notion.com/v1/search";
const dataSourceQueryUrl = (id: string) => `https://api.notion.com/v1/data_sources/${id}/query`;

describe("createNotionConnector — listTopLevel (T8)", () => {
  async function collect(connector: ReturnType<typeof createNotionConnector>) {
    const items = [];
    for await (const item of connector.listTopLevel({ accessToken: "access-token" })) {
      items.push(item);
    }
    return items;
  }

  it("paginates Search across 2+ pages and returns only top-level pages (parent.type === workspace)", async () => {
    const { fetchFn, calls } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "page-top-1",
                parent: { type: "workspace", workspace: true },
                last_edited_time: "2026-01-01T00:00:00.000Z",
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
                id: "page-top-2",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Física II") },
              },
              // A nested child page — must NOT be surfaced as a candidate.
              {
                object: "page",
                id: "page-child-of-top-1",
                parent: { type: "page_id", page_id: "page-top-1" },
                properties: { title: titleProp("Clase 1") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });
    const items = await collect(connector);

    expect(items.map((i) => i.externalId).sort()).toEqual(["page-top-1", "page-top-2"]);
    expect(items.find((i) => i.externalId === "page-top-1")?.title).toBe("Cálculo I");
    expect(items.every((i) => i.nodeType === "page" && i.externalParentId === null)).toBe(true);

    // Second Search call used the cursor from the first page's response.
    expect(calls.filter((c) => c.url === SEARCH_URL)).toHaveLength(2);
    expect((calls[1]!.body as { start_cursor?: string }).start_cursor).toBe("cursor-2");
  });

  it("expands a top-level data_source's rows as materias (nodeType=database, parent=the data_source id)", async () => {
    const dsId = "ds-top-1";
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "data_source",
                id: dsId,
                parent: { type: "database_id", database_id: "db-1" },
                database_parent: { type: "workspace", workspace: true },
                title: [{ plain_text: "Materias 2026" }],
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
      [dataSourceQueryUrl(dsId)]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "row-1",
                parent: { type: "data_source_id", data_source_id: dsId },
                properties: { Name: titleProp("Química I") },
              },
              {
                object: "page",
                id: "row-2",
                parent: { type: "data_source_id", data_source_id: dsId },
                properties: { Name: titleProp("Biología I") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });
    const items = await collect(connector);

    expect(items).toHaveLength(2);
    expect(items.map((i) => i.externalId).sort()).toEqual(["row-1", "row-2"]);
    for (const item of items) {
      expect(item.nodeType).toBe("database");
      expect(item.externalParentId).toBe(dsId);
    }
    expect(items.find((i) => i.externalId === "row-1")?.title).toBe("Química I");
  });

  it("flags possiblyNested when exactly one top-level page has 2+ child pages", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "facultad",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Facultad") },
              },
              {
                object: "page",
                id: "child-1",
                parent: { type: "page_id", page_id: "facultad" },
                properties: { title: titleProp("Materia A") },
              },
              {
                object: "page",
                id: "child-2",
                parent: { type: "page_id", page_id: "facultad" },
                properties: { title: titleProp("Materia B") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });
    const items = await collect(connector);

    expect(items).toHaveLength(1);
    expect(items[0]!.possiblyNested).toBe(true);
  });

  it("does NOT flag possiblyNested when there is more than one top-level candidate", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "top-1",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Materia A") },
              },
              {
                object: "page",
                id: "top-2",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Materia B") },
              },
              {
                object: "page",
                id: "child-of-top-1-a",
                parent: { type: "page_id", page_id: "top-1" },
                properties: { title: titleProp("Sub A") },
              },
              {
                object: "page",
                id: "child-of-top-1-b",
                parent: { type: "page_id", page_id: "top-1" },
                properties: { title: titleProp("Sub B") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });
    const items = await collect(connector);

    expect(items).toHaveLength(2);
    expect(items.every((i) => !i.possiblyNested)).toBe(true);
  });

  it("falls back to a null title when no title property has text (name fallback applied later, T4)", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "page-empty-title",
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

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });
    const items = await collect(connector);

    expect(items[0]!.title).toBeNull();
  });

  it("throttles: sleeps between successive Notion requests per minRequestIntervalMs", async () => {
    const sleepCalls: number[] = [];
    const sleepFn = async (ms: number) => {
      sleepCalls.push(ms);
    };

    const dsId = "ds-throttle";
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        {
          body: {
            results: [
              {
                object: "data_source",
                id: dsId,
                parent: { type: "database_id", database_id: "db-1" },
                database_parent: { type: "workspace", workspace: true },
                title: [{ plain_text: "DB" }],
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
      [dataSourceQueryUrl(dsId)]: [
        {
          body: {
            results: [
              {
                object: "page",
                id: "row-1",
                parent: { type: "data_source_id", data_source_id: dsId },
                properties: { Name: titleProp("Row 1") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({
      clientId,
      clientSecret,
      fetchFn,
      minRequestIntervalMs: 334,
      sleepFn,
    });
    await collect(connector);

    // 2 real Notion requests (1 search page + 1 data_source query page) -> the throttle gate is
    // consulted before each; the first has nothing to wait on (no prior request), the second
    // should have been made to wait close to the configured interval.
    expect(sleepCalls.length).toBeGreaterThanOrEqual(1);
    expect(sleepCalls.some((ms) => ms > 0)).toBe(true);
  });

  it("retries on 429 honoring Retry-After, then completes", async () => {
    const sleepCalls: number[] = [];
    const sleepFn = async (ms: number) => {
      sleepCalls.push(ms);
    };

    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        { status: 429, body: { message: "rate limited" }, headers: { "Retry-After": "2" } },
        {
          body: {
            results: [
              {
                object: "page",
                id: "page-after-429",
                parent: { type: "workspace", workspace: true },
                properties: { title: titleProp("Recovered") },
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        },
      ],
    });

    const connector = createNotionConnector({
      clientId,
      clientSecret,
      fetchFn,
      minRequestIntervalMs: 0,
      sleepFn,
    });
    const items = await collect(connector);

    expect(items).toHaveLength(1);
    expect(items[0]!.externalId).toBe("page-after-429");
    // The 429's Retry-After (2s) was honored — 2000ms shows up among the sleep calls.
    expect(sleepCalls).toContain(2000);
  });

  it("gives up after exhausting retries on repeated 429s", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [
        { status: 429, body: {}, headers: { "Retry-After": "0" } },
        { status: 429, body: {}, headers: { "Retry-After": "0" } },
        { status: 429, body: {}, headers: { "Retry-After": "0" } },
        { status: 429, body: {}, headers: { "Retry-After": "0" } },
      ],
    });

    const connector = createNotionConnector({
      clientId,
      clientSecret,
      fetchFn,
      minRequestIntervalMs: 0,
      maxRetries: 2,
      sleepFn: async () => {},
    });

    await expect(collect(connector)).rejects.toThrow(/429|rate limit/i);
  });

  it("a non-2xx, non-429 Search response throws a clear error", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [{ status: 500, body: { message: "boom" } }],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });

    await expect(collect(connector)).rejects.toThrow(/500/);
  });

  it("401 with a refreshToken present attempts refresh (stubbed, T7) instead of failing silently", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [{ status: 401, body: { message: "unauthorized" } }],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });

    async function consume() {
      for await (const _item of connector.listTopLevel({
        accessToken: "expired-token",
        refreshToken: "some-refresh-token",
      })) {
        // never reached
      }
    }

    // refresh() is still a stub (T7) — the attempt surfaces clearly rather than hanging or
    // silently returning nothing.
    await expect(consume()).rejects.toThrow(/refresh/i);
  });

  it("401 without a refreshToken fails clearly without attempting a refresh", async () => {
    const { fetchFn } = createScriptedFetch({
      [SEARCH_URL]: [{ status: 401, body: { message: "unauthorized" } }],
    });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn, minRequestIntervalMs: 0 });

    async function consume() {
      for await (const _item of connector.listTopLevel({ accessToken: "expired-token" })) {
        // never reached
      }
    }

    await expect(consume()).rejects.toThrow(/401|unauthorized/i);
  });
});
