import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { createDevSecretStore } from "@ally/connector-core";
import { db, schema } from "@ally/db";

import { requireAuth, type AuthVariables } from "../../middleware/require-auth";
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

    const credentials = await connector.exchangeCode({
      code: query.code,
      redirectUri: env.NOTION_CONNECTOR_REDIRECT_URI,
    });

    const notionConnectorRow = await db.query.connector.findFirst({
      where: (connectorTable, { eq: eqCol }) => eqCol(connectorTable.kind, "notion"),
    });
    if (!notionConnectorRow) {
      // Not a user-facing 4xx: this is a deployment/seed problem (T2's seed didn't run), not
      // something the caller did wrong.
      throw new Error(
        "[connectors/notion] connector catalog row for kind=notion is missing — run `pnpm --filter @ally/db db:seed`",
      );
    }

    const workspaceId = credentials.workspaceId ?? null;

    // Transactional create-or-reconnect (see the T7 dev log for the full reasoning):
    // `connector_secret.user_connector_id` is a NOT NULL FK (T4), so a secret can't be created
    // before its `user_connector` row exists, but `user_connector.credentials_ref` is also NOT
    // NULL, so a brand-new row needs a placeholder ref until the real one comes back from
    // `SecretStore.put`. Both the insert-or-update of `user_connector` and the `put` happen inside
    // one `db.transaction` — if either step fails, nothing is left half-written (no orphaned
    // placeholder row, no orphaned secret row).
    const userConnectorId = await db.transaction(async (tx) => {
      const existing = await tx.query.userConnector.findFirst({
        where: (uc, { and: andCol, eq: eqCol, isNull: isNullCol }) =>
          andCol(
            eqCol(uc.userId, userId),
            eqCol(uc.connectorId, notionConnectorRow.id),
            workspaceId === null ? isNullCol(uc.workspaceId) : eqCol(uc.workspaceId, workspaceId),
            isNullCol(uc.disconnectedAt),
          ),
      });

      // Constructed against `tx`, not the module-level `db` — same connection/transaction as the
      // user_connector read/write below, so a failure here rolls back everything together.
      const secretStore = createDevSecretStore({ db: tx });

      if (existing) {
        // Re-authorizing an already-active (user, connector, workspace) — e.g. a double
        // connect/callback, or the student re-granting consent without disconnecting first.
        // Rotate the secret in place (same connector_secret row, same credentials_ref) rather than
        // violating connector_secret's UNIQUE(user_connector_id) (T4) with a second row.
        await secretStore.put(existing.id, credentials, existing.credentialsRef);
        await tx
          .update(schema.userConnector)
          .set({ workspaceName: credentials.workspaceName ?? null, lastSyncedAt: new Date() })
          .where(eq(schema.userConnector.id, existing.id));
        return existing.id;
      }

      const inserted = await tx
        .insert(schema.userConnector)
        .values({
          userId,
          connectorId: notionConnectorRow.id,
          credentialsRef: "secret://connector/pending",
          workspaceId,
          workspaceName: credentials.workspaceName ?? null,
        })
        .returning({ id: schema.userConnector.id });

      const newUserConnectorId = inserted[0]!.id;
      const ref = await secretStore.put(newUserConnectorId, credentials);

      await tx
        .update(schema.userConnector)
        .set({ credentialsRef: ref })
        .where(eq(schema.userConnector.id, newUserConnectorId));

      return newUserConnectorId;
    });

    return c.json({ status: "connected", userConnectorId }, 200);
  });
