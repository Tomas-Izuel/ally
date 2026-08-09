import { Hono } from "hono";

import { requireAuth, type AuthVariables } from "../../middleware/require-auth";
import { connectorDeps } from "../deps";
import { connectNotion } from "./connect.service";
import { env, notionConnector as connector } from "./index";
import { InvalidStateError, signState, verifyState } from "./state";

/**
 * Notion connector OAuth **handshake only** (T7, arch §5.1, dedicated flow — separate from the
 * login OAuth in `@ally/auth`, D3). Mounted at `/api/connectors/notion` by `app.ts`. Both routes
 * sit behind `requireAuth`, same as every other protected domain route (`me.ts`) —
 * `c.get("userId")` is the tenant.
 *
 * **T9 sync-move refactor:** this module used to also own `POST /:userConnectorId/sync` (T8), but
 * `sync` isn't actually Notion-specific — it's a connector-agnostic operation on a `user_connector`
 * that happens to dispatch to a `Connector` implementation. It moved to the generic
 * `../routes.ts` (`POST /api/connectors/:userConnectorId/sync`, dispatched via
 * `../registry.ts`'s `resolveConnector`), fixing a pre-existing path mismatch against arch §5.1's
 * endpoint table (see the T9 dev log for the full account). This file now contains exactly the two
 * things that ARE genuinely Notion-specific: building Notion's authorize URL and exchanging
 * Notion's OAuth code. `env`/`connector` are imported from `./index` (shared with the generic
 * router, which needs the same `Connector` instance for its own sync/disconnect dispatch) instead
 * of being constructed here — see `./index.ts`'s doc comment for why.
 *
 * D3 respected: no `auth.api.getAccessToken`, no read/write of better-auth's `account` table
 * anywhere in this module. The connector's credentials live only in `connector_secret` (T4/T6),
 * addressed by `user_connector.credentials_ref`.
 */
export const notionConnectorRoutes = new Hono<{ Variables: AuthVariables }>()
  .use("*", requireAuth)
  .get("/connect", (c) => {
    const userId = c.get("userId");
    const state = signState({ userId, secret: env.BETTER_AUTH_SECRET });
    const url = connector.buildAuthorizationUrl({
      state,
      redirectUri: env.NOTION_CONNECTOR_REDIRECT_URI,
    });
    return c.redirect(url, 302);
  })
  .get("/callback", async (c) => {
    const userId = c.get("userId");
    const query = c.req.query();

    // `error` (Notion's page-picker was declined, e.g. `access_denied`) short-circuits before any
    // state/code validation — the student didn't authorize anything, so there is nothing to verify
    // and nothing to write. Not a server error: 200 with a small, non-sensitive status body (no
    // apps/web page to redirect to yet — this is a placeholder response, see the dev log).
    if (query.error) {
      return c.json({ status: "cancelled", error: query.error }, 200);
    }

    if (!query.state) {
      return c.json({ error: "Missing state" }, 400);
    }

    let statePayload: { userId: string };
    try {
      statePayload = verifyState({ state: query.state, secret: env.BETTER_AUTH_SECRET });
    } catch (err) {
      if (err instanceof InvalidStateError) {
        return c.json({ error: "Invalid state" }, 400);
      }
      throw err;
    }

    // Ties the state to the CURRENT session, not just "some valid signature" — a state validly
    // signed for a different userId (e.g. replayed, or forged by someone who captured someone
    // else's redirect) must not be honored under this session.
    if (statePayload.userId !== userId) {
      return c.json({ error: "Invalid state" }, 400);
    }

    if (!query.code) {
      return c.json({ error: "Missing code" }, 400);
    }

    // Boundary checks done (state verified, code present) — the rest (exchange + transactional
    // create-or-reconnect) is Hono-free domain work in `connectNotion` (ADR 04 §6/R4).
    const { userConnectorId } = await connectNotion({ userId, code: query.code }, connectorDeps);

    return c.json({ status: "connected", userConnectorId }, 200);
  });
