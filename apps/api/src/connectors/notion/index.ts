import { createNotionConnector } from "./client";
import { parseEnv } from "./env";

/**
 * Single, shared construction point for the Notion `Connector` instance + its validated env.
 * Both `./routes.ts` (OAuth `connect`/`callback` — the only genuinely Notion-specific endpoints)
 * and the generic `../routes.ts` (sync, disconnect's revoke — connector-agnostic endpoints that
 * happen to dispatch to this implementation via `../registry.ts`) import from here instead of each
 * calling `parseEnv`/`createNotionConnector` themselves. Extracted during the T9 sync-move refactor
 * — before this, `../routes.ts` had its own second, independently-constructed `createNotionConnector`
 * instance (re-validating the same env vars a second time) purely to call `revoke` on disconnect;
 * that redundancy is exactly what this module removes.
 *
 * Fail-fast (same pattern as `@ally/auth`'s `auth.ts`): any consumer that imports this module
 * (directly or transitively via `./routes.ts` / `../registry.ts` / `app.ts`) triggers env
 * validation immediately.
 */
export const env = parseEnv(process.env);

export const notionConnector = createNotionConnector({
  clientId: env.NOTION_CONNECTOR_CLIENT_ID,
  clientSecret: env.NOTION_CONNECTOR_CLIENT_SECRET,
});
