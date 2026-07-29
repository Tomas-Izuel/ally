import type { Connector, ConnectorCredentials, DiscoveredSubject } from "@ally/connector-core";

/**
 * `Notion-Version` pinned per the architecture doc's research (arch §3, Context7-verified against
 * developers.notion.com/reference/versioning). Bump deliberately, not silently, if Notion ships a
 * breaking version — this is the one place that string is declared.
 */
const NOTION_VERSION = "2026-03-11";
const AUTHORIZE_URL = "https://api.notion.com/v1/oauth/authorize";
const TOKEN_URL = "https://api.notion.com/v1/oauth/token";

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

/**
 * Partial `Connector` implementation for Notion (T7, arch §5.1/§7). "Partial" in the functional
 * sense the task doc uses it — the type is the full `Connector` interface from
 * `@ally/connector-core` (T5), but `refresh`/`listTopLevel` are deliberate, documented stubs (their
 * real behavior is T8's and a future product decision's job respectively), not silent no-ops.
 *
 * `fetchFn` is injectable so unit tests (`client.test.ts`) never make a real network call to
 * Notion. When omitted, `exchangeCode` falls back to `globalThis.fetch` looked up **at call time**
 * (not captured once at construction time) — this is what lets `routes.test.ts` monkey-patch
 * `globalThis.fetch` around a call through the real, already-constructed `routes.ts` module-level
 * connector and have it actually take effect; capturing `fetch` into a closure variable here would
 * freeze in whatever `globalThis.fetch` was at import time, before any test had a chance to swap it.
 */
export function createNotionConnector(params: {
  clientId: string;
  clientSecret: string;
  fetchFn?: FetchLike;
}): Connector {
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
      throw new Error(
        "[connectors/notion] refresh not implemented yet — token rotation policy is an open " +
          "product decision (arch §9, open question 5)",
      );
    },

    async *listTopLevel(_credentials): AsyncIterable<DiscoveredSubject> {
      // Discovery (Search top-level, pagination, throttling) is T8's job — see
      // docs/pipelines/2026-07-14-notion-connector/01-tasks.md T8.
      throw new Error("[connectors/notion] listTopLevel not implemented yet — see T8");
      // eslint-disable-next-line no-unreachable
      yield* [];
    },
  };
}
