import type { Connector, ConnectorCredentials, DiscoveredSubject } from "@ally/connector-core";

/**
 * `Notion-Version` pinned per the architecture doc's research (arch §3, Context7-verified against
 * developers.notion.com/reference/versioning). Bump deliberately, not silently, if Notion ships a
 * breaking version — this is the one place that string is declared.
 */
const NOTION_VERSION = "2026-03-11";
const AUTHORIZE_URL = "https://api.notion.com/v1/oauth/authorize";
const TOKEN_URL = "https://api.notion.com/v1/oauth/token";
const REVOKE_URL = "https://api.notion.com/v1/oauth/revoke";
const SEARCH_URL = "https://api.notion.com/v1/search";
const dataSourceQueryUrl = (dataSourceId: string) =>
  `https://api.notion.com/v1/data_sources/${dataSourceId}/query`;

/** Shape of a successful `POST /v1/oauth/token` response (Context7-verified, create-a-token). */
interface NotionTokenResponse {
  access_token: string;
  refresh_token?: string | null;
  workspace_id?: string;
  workspace_name?: string;
  bot_id?: string;
  owner?: unknown;
  duplicated_template_id?: string | null;
}

/**
 * Narrower shape than `typeof fetch` — Bun's global `fetch` type also requires a `preconnect`
 * static method, which a plain injected test double has no reason to implement. This is the
 * structural shape `client.test.ts`'s fakes and the real `fetch` both satisfy.
 */
type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------------------
// listTopLevel (T8) — discovery types, verified against Context7
// (developers.notion.com) for the post-2025-09-03 API model.
// ---------------------------------------------------------------------------

/**
 * A Notion object's `parent` pointer. Two shapes matter here: `{ type: "workspace" }` (true
 * top-level — this IS what "shared with the connection, at the root" means) and `{ type:
 * "page_id", page_id }` (nested under another page — used only for the `possiblyNested`
 * heuristic, never promoted to a candidate itself).
 */
interface NotionParent {
  type: string;
  page_id?: string;
  database_id?: string;
  data_source_id?: string;
}

interface NotionRichText {
  plain_text?: string;
}

interface NotionPropertyValue {
  type: string;
  title?: NotionRichText[];
}

/** A Notion `page` object (also the shape of a database row — rows ARE pages, per Notion's model). */
interface NotionPageObject {
  object: "page";
  id: string;
  parent: NotionParent;
  last_edited_time?: string;
  properties?: Record<string, NotionPropertyValue>;
}

/**
 * A Notion `data_source` object — what `POST /v1/search` returns for a shared database since the
 * 2025-09-03 API migration (a database can now hold multiple data sources; the data source, not
 * the database, is the directly queryable/addressable unit). `database_parent` is Notion's own
 * convenience field: the PARENT OF THE DATABASE (the data source's grandparent) — exactly what's
 * needed to detect "this database is shared at the workspace root" without a second API call to
 * fetch the database object itself.
 */
interface NotionDataSourceObject {
  object: "data_source";
  id: string;
  parent: NotionParent; // always { type: "database_id", database_id }
  database_parent?: NotionParent;
  title?: NotionRichText[];
  last_edited_time?: string;
}

type NotionSearchResultItem = NotionPageObject | NotionDataSourceObject | { object: string };

interface NotionPaginatedResponse<T> {
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
}

class NotionUnauthorizedError extends Error {}

/** Extracts a human-readable title from a page's (or database row's) title-type property. The
 * property NAME varies per schema ("Title", "Name", "title", ...) — only its `type` is guaranteed
 * to be `"title"` (Notion enforces exactly one such property per page/data source schema). */
function extractPageTitle(page: NotionPageObject): string | null {
  const titleProperty = Object.values(page.properties ?? {}).find((prop) => prop.type === "title");
  const text = titleProperty?.title?.[0]?.plain_text;
  return text && text.length > 0 ? text : null;
}

function isNotionPage(item: NotionSearchResultItem): item is NotionPageObject {
  return item.object === "page";
}

function isNotionDataSource(item: NotionSearchResultItem): item is NotionDataSourceObject {
  return item.object === "data_source";
}

function isTopLevelPage(page: NotionPageObject): boolean {
  return page.parent?.type === "workspace";
}

function isTopLevelDataSource(dataSource: NotionDataSourceObject): boolean {
  return dataSource.database_parent?.type === "workspace";
}

async function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bounded backoff (task doc: "backoff acotado") — a misbehaving/misconfigured Retry-After never
 * hangs a sync indefinitely. */
const MAX_RETRY_AFTER_SECONDS = 30;

/**
 * One authenticated `POST` to the Notion API with 429 handling (bounded retries, honoring
 * `Retry-After`, Context7-verified: an integer number of seconds). Non-429 non-2xx responses throw
 * immediately — those are real errors (bad request, 401, 500, ...), not something a client-side
 * retry fixes. 401s are surfaced as `NotionUnauthorizedError` so the caller can decide whether a
 * refresh is worth attempting.
 */
async function notionApiRequest(params: {
  activeFetch: FetchLike;
  accessToken: string;
  url: string;
  body: Record<string, unknown>;
  sleepFn: (ms: number) => Promise<void>;
  maxRetries: number;
}): Promise<unknown> {
  for (let attempt = 0; attempt <= params.maxRetries; attempt++) {
    const response = await params.activeFetch(params.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        "Content-Type": "application/json",
        "Notion-Version": NOTION_VERSION,
      },
      body: JSON.stringify(params.body),
    });

    if (response.status === 429) {
      if (attempt === params.maxRetries) {
        throw new Error(
          `[connectors/notion] rate limited (429) requesting ${params.url} — exceeded ${params.maxRetries} retries`,
        );
      }
      const retryAfterSeconds = Number(response.headers.get("retry-after") ?? "1") || 1;
      const waitMs = Math.min(Math.max(retryAfterSeconds, 0), MAX_RETRY_AFTER_SECONDS) * 1000;
      await params.sleepFn(waitMs);
      continue;
    }

    if (response.status === 401) {
      throw new NotionUnauthorizedError(`[connectors/notion] request to ${params.url} failed with status 401`);
    }

    if (!response.ok) {
      throw new Error(`[connectors/notion] request to ${params.url} failed with status ${response.status}`);
    }

    return response.json();
  }

  // Unreachable (the loop above always returns or throws), but keeps TS's control-flow analysis
  // happy without an explicit non-null assertion at every call site.
  throw new Error(`[connectors/notion] request to ${params.url} exhausted its retry loop unexpectedly`);
}

/**
 * Partial `Connector` implementation for Notion (T7 authorize/exchangeCode/refresh-stub; T8 real
 * `listTopLevel`). `fetchFn` is injectable so unit tests (`client.test.ts`) never make a real
 * network call to Notion. When omitted, `exchangeCode`/`listTopLevel` fall back to
 * `globalThis.fetch` looked up **at call time** (not captured once at construction time) — this is
 * what lets `routes.test.ts` monkey-patch `globalThis.fetch` around a call through the real,
 * already-constructed `routes.ts` module-level connector and have it actually take effect;
 * capturing `fetch` into a closure variable here would freeze in whatever `globalThis.fetch` was
 * at import time, before any test had a chance to swap it.
 *
 * `minRequestIntervalMs`/`sleepFn`/`maxRetries` are also injectable — real defaults give ~3 rps
 * (task doc's throttle target) and a bounded 429 backoff; tests override them to run fast and
 * deterministically without real wall-clock waits (same seam pattern as `fetchFn`).
 */
export function createNotionConnector(params: {
  clientId: string;
  clientSecret: string;
  fetchFn?: FetchLike;
  minRequestIntervalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetries?: number;
}): Connector {
  const minRequestIntervalMs = params.minRequestIntervalMs ?? 334; // ~3 rps
  const sleepFn = params.sleepFn ?? defaultSleep;
  const maxRetries = params.maxRetries ?? 3;

  return {
    kind: "notion",

    buildAuthorizationUrl({ state, redirectUri }) {
      const url = new URL(AUTHORIZE_URL);
      url.searchParams.set("owner", "user");
      url.searchParams.set("client_id", params.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", state);
      return url.toString();
    },

    async exchangeCode({ code, redirectUri }): Promise<ConnectorCredentials> {
      const basicAuth = Buffer.from(`${params.clientId}:${params.clientSecret}`).toString("base64");
      const activeFetch = params.fetchFn ?? globalThis.fetch;

      const response = await activeFetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basicAuth}`,
          "Content-Type": "application/json",
          "Notion-Version": NOTION_VERSION,
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
        }),
      });

      if (!response.ok) {
        // Deliberately NOT interpolating the response body into the error — an error body from
        // Notion could in principle echo back request fields; the status code is enough to debug
        // from, and it is guaranteed never to contain client_secret/tokens.
        throw new Error(`[connectors/notion] token exchange failed with status ${response.status}`);
      }

      const body = (await response.json()) as NotionTokenResponse;

      const raw: Record<string, unknown> = {};
      if (body.bot_id) raw.bot_id = body.bot_id;
      if (body.owner) raw.owner = body.owner;
      if (body.duplicated_template_id) raw.duplicated_template_id = body.duplicated_template_id;

      return {
        accessToken: body.access_token,
        ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
        ...(body.workspace_id ? { workspaceId: body.workspace_id } : {}),
        ...(body.workspace_name ? { workspaceName: body.workspace_name } : {}),
        raw,
      };
    },

    async refresh(_credentials): Promise<ConnectorCredentials> {
      // Stubbed per T7 scope (task doc: "refresh? puede quedar stubeado... la política de
      // rotación quedó como decisión abierta del usuario", arch §9 open question 5). Notion's
      // `grant_type=refresh_token` request shape is documented and unblocked for whoever
      // implements this; this stub just refuses to silently pretend to rotate a token.
      // `listTopLevel` (T8) already has a call site wired up for this (see below) — a 401 with a
      // `refreshToken` present calls this and surfaces whatever it does (today: this error).
      throw new Error(
        "[connectors/notion] refresh not implemented yet — token rotation policy is an open " +
          "product decision (arch §9, open question 5)",
      );
    },

    /**
     * Best-effort remote revocation (T9, `DELETE /api/connectors/:userConnectorId`). Real
     * implementation — Context7-verified `POST /v1/oauth/revoke` exists for public integrations:
     * same Basic-auth scheme as the token exchange (`client_id:client_secret`), `Notion-Version`
     * header, body `{ token }`. Success returns `{ request_id }` (not read here — nothing to do
     * with it); this throws on a non-2xx response same as every other method here. The CALLER
     * (`routes.ts`'s disconnect handler) is what makes this "best-effort" — it catches and logs,
     * never letting a revoke failure block the local soft-disconnect.
     */
    async revoke(credentials): Promise<void> {
      const basicAuth = Buffer.from(`${params.clientId}:${params.clientSecret}`).toString("base64");
      const activeFetch = params.fetchFn ?? globalThis.fetch;

      const response = await activeFetch(REVOKE_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basicAuth}`,
          "Content-Type": "application/json",
          "Notion-Version": NOTION_VERSION,
        },
        body: JSON.stringify({ token: credentials.accessToken }),
      });

      if (!response.ok) {
        // Deliberately NOT interpolating the response body OR the token into the error.
        throw new Error(`[connectors/notion] token revoke failed with status ${response.status}`);
      }
    },

    /**
     * Discovers top-level materias (T8, arch §3.2/§5.4): paginates `POST /v1/search` (throttled,
     * 429-aware), keeps only objects shared directly at the workspace root
     * (`parent.type === "workspace"` for pages; `database_parent.type === "workspace"` for data
     * sources — see `NotionDataSourceObject`'s doc comment for why the latter needs no extra
     * lookup), and for each top-level **data_source** (Notion's post-2025-09-03 stand-in for a
     * shared "database") expands its rows via `POST /v1/data_sources/{id}/query`, throttled and
     * paginated the same way. Does NOT walk into page/block content (arch §3.2 — that's the
     * embeddings slice).
     *
     * Two phases, deliberately: (1) the top-level Search pass is buffered in memory before
     * anything is yielded — the `possiblyNested` heuristic (arch §2.5) is a *global* property
     * ("is there exactly one top-level candidate overall, and does it have several child pages")
     * that can't be decided from a single page of results in isolation, and the top-level result
     * set here is expected to be small (a handful of shared items, not a whole workspace). (2)
     * Each top-level data_source's row-expansion streams progressively (yielded as each Notion API
     * page of rows arrives) — that's where result counts can be large (hundreds of database rows),
     * so buffering the whole thing first would be the wrong trade-off there.
     */
    async *listTopLevel(credentials): AsyncIterable<DiscoveredSubject> {
      const activeFetch = params.fetchFn ?? globalThis.fetch;
      let activeCredentials = credentials;
      let attemptedRefresh = false;
      let lastRequestAt = 0;

      const throttledRequest = async (url: string, body: Record<string, unknown>): Promise<unknown> => {
        const waitMs = lastRequestAt + minRequestIntervalMs - Date.now();
        if (waitMs > 0) {
          await sleepFn(waitMs);
        }
        lastRequestAt = Date.now();

        try {
          return await notionApiRequest({
            activeFetch,
            accessToken: activeCredentials.accessToken,
            url,
            body,
            sleepFn,
            maxRetries,
          });
        } catch (err) {
          if (!(err instanceof NotionUnauthorizedError) || attemptedRefresh) {
            throw err;
          }
          attemptedRefresh = true;
          if (!activeCredentials.refreshToken) {
            throw err;
          }
          // `refresh` is still a stub (T7) — this call is expected to throw today. It's wired up
          // so that once refresh is implemented (arch §9, open question 5), 401s during discovery
          // start working with zero changes here.
          activeCredentials = await this.refresh!(activeCredentials);
          return notionApiRequest({
            activeFetch,
            accessToken: activeCredentials.accessToken,
            url,
            body,
            sleepFn,
            maxRetries,
          });
        }
      };

      // Phase 1: gather every shared object (buffered — see doc comment above).
      const allResults: NotionSearchResultItem[] = [];
      let cursor: string | undefined;
      do {
        const body: Record<string, unknown> = { page_size: 100 };
        if (cursor) body.start_cursor = cursor;

        const page = (await throttledRequest(SEARCH_URL, body)) as NotionPaginatedResponse<NotionSearchResultItem>;
        allResults.push(...page.results);
        cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
      } while (cursor);

      const pages = allResults.filter(isNotionPage);
      const dataSources = allResults.filter(isNotionDataSource);

      const topLevelPages = pages.filter(isTopLevelPage);
      const topLevelDataSources = dataSources.filter(isTopLevelDataSource);
      const totalTopLevelCount = topLevelPages.length + topLevelDataSources.length;

      // Tally of "how many pages report parent.page_id === X" — feeds the possiblyNested
      // heuristic. Computed over ALL pages (not just top-level ones), since the whole point is
      // counting non-top-level children of a top-level page.
      const childPageCountByParentId = new Map<string, number>();
      for (const page of pages) {
        if (page.parent.type === "page_id" && page.parent.page_id) {
          childPageCountByParentId.set(
            page.parent.page_id,
            (childPageCountByParentId.get(page.parent.page_id) ?? 0) + 1,
          );
        }
      }

      for (const page of topLevelPages) {
        const childCount = childPageCountByParentId.get(page.id) ?? 0;
        yield {
          externalId: page.id,
          externalParentId: null,
          nodeType: "page",
          title: extractPageTitle(page),
          possiblyNested: totalTopLevelCount === 1 && childCount >= 2,
          raw: { last_edited_time: page.last_edited_time },
        };
      }

      // Phase 2: expand each top-level data_source's rows (E4/"regla sub-1") — each row is one
      // materia. `nodeType: "database"` (not "page", even though the row IS a Notion "page" object)
      // deliberately preserves provenance: this materia came from a shared database's schema, not
      // from a directly-shared standalone page — the distinction arch's data-model calls out as
      // "regla sub-1" and the one place `subject.node_type` actually needs both enum values.
      for (const dataSource of topLevelDataSources) {
        let rowCursor: string | undefined;
        do {
          const rowBody: Record<string, unknown> = { page_size: 100 };
          if (rowCursor) rowBody.start_cursor = rowCursor;

          const rowPage = (await throttledRequest(
            dataSourceQueryUrl(dataSource.id),
            rowBody,
          )) as NotionPaginatedResponse<NotionPageObject>;

          for (const row of rowPage.results) {
            yield {
              externalId: row.id,
              externalParentId: dataSource.id,
              nodeType: "database",
              title: extractPageTitle(row),
              raw: { last_edited_time: row.last_edited_time },
            };
          }

          rowCursor = rowPage.has_more ? (rowPage.next_cursor ?? undefined) : undefined;
        } while (rowCursor);
      }
    },
  };
}
