import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";

import type { DiscoveredSubject } from "@ally/connector-core";
import { createDevSecretStore } from "@ally/connector-core";
import { SyncResult } from "@ally/contracts";
import { db, schema } from "@ally/db";

import { requireAuth, type AuthVariables } from "../../middleware/require-auth";
import { createNotionConnector } from "./client";
import { discoverSubjects } from "./discover";
import { parseEnv } from "./env";
import { InvalidStateError, signState, verifyState } from "./state";

/** Path params must look like a UUID before ever reaching a query on a `uuid` column — Postgres
 * throws a raw type-cast error (500) for a malformed UUID literal, which would leak "this is a
 * structurally-invalid id" as a different failure mode than "this id doesn't exist"/"isn't yours".
 * Both must look identical to the caller (404), per the same "don't leak existence" reasoning as
 * the ownership check below. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fail-fast (same pattern as @ally/auth's auth.ts): any consumer that imports this module
// (directly or via app.ts) triggers env validation immediately.
const env = parseEnv(process.env);

const connector = createNotionConnector({
  clientId: env.NOTION_CONNECTOR_CLIENT_ID,
  clientSecret: env.NOTION_CONNECTOR_CLIENT_SECRET,
});

/**
 * Notion connector OAuth endpoints (T7, arch §5.1, dedicated flow — separate from the login OAuth
 * in `@ally/auth`, D3). Mounted at `/api/connectors/notion` by `app.ts`. Both routes sit behind
 * `requireAuth`, same as every other protected domain route (`me.ts`) — `c.get("userId")` is the
 * tenant.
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
  })
  .post("/:userConnectorId/sync", async (c) => {
    const userId = c.get("userId");
    const userConnectorId = c.req.param("userConnectorId");

    if (!UUID_PATTERN.test(userConnectorId)) {
      return c.json({ error: "Not found" }, 404);
    }

    const userConnectorRow = await db.query.userConnector.findFirst({
      where: (uc, { eq: eqCol }) => eqCol(uc.id, userConnectorId),
    });

    // Ownership (T8 task doc): unknown id, someone else's connection, and an already-disconnected
    // connection all 404 identically — a 403 would leak "yes, this id exists" to a caller who
    // doesn't own it, which is exactly the information a tenant-isolation boundary must not leak.
    // A disconnected connector 404s too: "sync" isn't a defined operation on a connection that's
    // been torn down (T9 owns reconnect/disconnect semantics, not this endpoint).
    if (!userConnectorRow || userConnectorRow.userId !== userId || userConnectorRow.disconnectedAt) {
      return c.json({ error: "Not found" }, 404);
    }

    const secretStore = createDevSecretStore({ db });
    const credentials = await secretStore.get(userConnectorRow.credentialsRef);

    const discovered: DiscoveredSubject[] = [];
    let latestEditedTime: string | undefined;
    for await (const candidate of connector.listTopLevel(credentials)) {
      discovered.push(candidate);
      const editedTime = (candidate.raw as { last_edited_time?: string } | undefined)?.last_edited_time;
      if (editedTime && (!latestEditedTime || editedTime > latestEditedTime)) {
        latestEditedTime = editedTime;
      }
    }

    const existingRows = await db.query.subject.findMany({
      where: (subjectTable, { eq: eqCol }) => eqCol(subjectTable.userConnectorId, userConnectorId),
      columns: { id: true, externalId: true, deletedAt: true },
    });

    // Pure planning (T8): no I/O happens inside discoverSubjects — see its doc comment for why
    // that matters (reusable by a future async worker, arch §5.7).
    const plan = discoverSubjects({ discovered, existing: existingRows });

    await db.transaction(async (tx) => {
      for (const entry of plan.upserts) {
        await tx
          .insert(schema.subject)
          .values({
            userId,
            userConnectorId,
            externalId: entry.externalId,
            externalParentId: entry.externalParentId,
            nodeType: entry.nodeType,
            name: entry.name,
            lastSyncedAt: new Date(),
            deletedAt: null,
          })
          .onConflictDoUpdate({
            target: [schema.subject.userConnectorId, schema.subject.externalId],
            set: {
              name: entry.name,
              nodeType: entry.nodeType,
              externalParentId: entry.externalParentId,
              deletedAt: null,
              lastSyncedAt: new Date(),
            },
          });
      }

      if (plan.deleteIds.length > 0) {
        await tx
          .update(schema.subject)
          .set({ deletedAt: new Date() })
          .where(inArray(schema.subject.id, plan.deleteIds));
      }

      // Notion has no real delta/incremental token (arch §3.3) — `sync_cursor` is written here as
      // an advisory watermark only (the max `last_edited_time` seen this run), NOT consulted by
      // this endpoint to filter anything: every sync is a full re-discovery. It's stored so a
      // future incremental-search enhancement (sorting Search by last_edited_time descending and
      // stopping once a row's last_edited_time <= cursor) has something to read without a schema
      // change. Left untouched when nothing was discovered, rather than overwritten with nothing.
      await tx
        .update(schema.userConnector)
        .set({
          lastSyncedAt: new Date(),
          ...(latestEditedTime ? { syncCursor: latestEditedTime } : {}),
        })
        .where(eq(schema.userConnector.id, userConnectorId));
    });

    const result = SyncResult.parse({
      topLevelSeen: discovered.length,
      subjectsUpserted: plan.upserts.length,
      subjectsDeleted: plan.deleteIds.length,
      warnings: plan.warnings,
    });

    return c.json(result, 200);
  });
