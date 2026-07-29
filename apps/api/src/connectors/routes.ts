import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";

import type { DiscoveredSubject } from "@ally/connector-core";
import { createDevSecretStore } from "@ally/connector-core";
import { ConnectorSummary, SubjectCandidate, SubjectCandidatesResponse, SyncResult } from "@ally/contracts";
import { db, schema } from "@ally/db";

import { requireAuth, type AuthVariables } from "../middleware/require-auth";
import { discoverSubjects } from "./notion/discover";
import { findOwnedUserConnector } from "./ownership";
import { resolveConnector } from "./registry";

/**
 * Connector-agnostic endpoints (T9, arch §5.1) — mounted at `/api/connectors` by `app.ts`. Cut
 * point of the Notion connector slice: sync (discovery), candidates (read), connection summary
 * (read), disconnect (soft, best-effort remote revoke). Selecting/materializing candidates into
 * imported content is the next slice, out of scope here.
 *
 * **T9 sync-move refactor (fixes a T8 deviation from arch §5.1):** `POST /:userConnectorId/sync`
 * used to live on `connectors/notion/routes.ts`, mounted under `/api/connectors/notion`, making its
 * real path `/api/connectors/notion/:userConnectorId/sync` — but sync isn't Notion-specific (it's
 * an operation on any `user_connector`, dispatched by `kind` via `./registry.ts`'s
 * `resolveConnector`), and both the arch doc's endpoint table and `@ally/contracts`'s own
 * `SyncResult` doc comment always specified the generic path used here. Moved, with its ownership
 * check switched from an inline query (T8) to this file's shared `findOwnedUserConnector` (same
 * helper candidates/disconnect already used) — one tenancy/404 implementation for every
 * per-connection operation now, not two. See the T9 dev log for the full account of the original
 * discrepancy and this fix. Disconnect's revoke also now dispatches through `resolveConnector`
 * instead of constructing its own separate Notion connector instance (that redundant construction
 * — a second `parseEnv`/`createNotionConnector` call living in this very file — is exactly what
 * `./notion/index.ts` + `./registry.ts` were introduced to remove).
 */
export const connectorsRoutes = new Hono<{ Variables: AuthVariables }>()
  .use("*", requireAuth)
  .get("/:userConnectorId/subjects/candidates", async (c) => {
    const userId = c.get("userId");
    const userConnectorId = c.req.param("userConnectorId");

    // `requireActive: false` — a disconnected connection's previously-discovered candidates are
    // still a valid read (subject rows aren't deleted on disconnect); unlike sync or this file's
    // own DELETE below, "viewing candidates" isn't an operation on the live connection.
    const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: false });
    if (!userConnector) {
      return c.json({ error: "Not found" }, 404);
    }

    const rows = await db.query.subject.findMany({
      where: (subjectTable, { and, eq: eqCol, isNull }) =>
        and(
          eqCol(subjectTable.userConnectorId, userConnectorId),
          eqCol(subjectTable.imported, false),
          isNull(subjectTable.deletedAt),
        ),
    });

    const candidates: SubjectCandidate[] = rows.map((row) =>
      SubjectCandidate.parse({
        id: row.id,
        externalId: row.externalId,
        title: row.name,
        nodeType: row.nodeType,
        // possiblyNested is deliberately omitted (optional in the contract) — it was T8's
        // transient sync-time warning, never persisted on `subject`. Never invented here.
      }),
    );

    return c.json(SubjectCandidatesResponse.parse({ candidates }), 200);
  })
  .get("/", async (c) => {
    const userId = c.get("userId");

    const rows = await db
      .select({
        id: schema.userConnector.id,
        kind: schema.connector.kind,
        workspaceName: schema.userConnector.workspaceName,
        lastSyncedAt: schema.userConnector.lastSyncedAt,
        disconnectedAt: schema.userConnector.disconnectedAt,
      })
      .from(schema.userConnector)
      .innerJoin(schema.connector, eq(schema.userConnector.connectorId, schema.connector.id))
      .where(eq(schema.userConnector.userId, userId));

    // Bare array (T1's contract: GET /api/connectors is NOT wrapped, unlike
    // SubjectCandidatesResponse) — see packages/contracts/src/connector.ts's doc comment on
    // ConnectorSummary and the T1 dev log for why this one endpoint differs.
    const summaries: ConnectorSummary[] = rows.map((row) =>
      ConnectorSummary.parse({
        id: row.id,
        kind: row.kind,
        workspaceName: row.workspaceName,
        lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
        disconnectedAt: row.disconnectedAt ? row.disconnectedAt.toISOString() : null,
      }),
    );

    return c.json(summaries, 200);
  })
  .post("/:userConnectorId/sync", async (c) => {
    const userId = c.get("userId");
    const userConnectorId = c.req.param("userConnectorId");

    // Same active-only ownership rule as disconnect: syncing an already-disconnected connection
    // isn't a defined operation (404, not a no-op 200) — there's nothing live to discover against.
    const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: true });
    if (!userConnector) {
      return c.json({ error: "Not found" }, 404);
    }

    // Dispatch by kind (T9): resolveConnector throws for an unmapped kind, which is an impossible
    // state today (only "notion" is seeded, T2) — that throw propagates as a 500, correctly, since
    // it isn't something the caller did wrong.
    const connector = resolveConnector(userConnector.kind);

    const secretStore = createDevSecretStore({ db });
    const credentials = await secretStore.get(userConnector.credentialsRef);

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
  })
  .delete("/:userConnectorId", async (c) => {
    const userId = c.get("userId");
    const userConnectorId = c.req.param("userConnectorId");

    // Same active-only ownership rule as sync: disconnecting an already-disconnected connection
    // isn't a defined operation (idempotent-via-404, not idempotent-via-200).
    const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: true });
    if (!userConnector) {
      return c.json({ error: "Not found" }, 404);
    }

    // Best-effort remote revoke (T9) — reading credentials AND the revoke call itself are both
    // wrapped: neither is allowed to block the local soft-disconnect, which must always succeed
    // once ownership is confirmed. Never logs the token itself, only that an attempt failed.
    try {
      const connector = resolveConnector(userConnector.kind);
      const secretStore = createDevSecretStore({ db });
      const credentials = await secretStore.get(userConnector.credentialsRef);
      await connector.revoke?.(credentials);
    } catch (err) {
      console.warn(
        "[connectors] best-effort token revoke failed during disconnect (continuing):",
        err instanceof Error ? err.message : "unknown error",
      );
    }

    // The secret is deleted unconditionally (regardless of whether the remote revoke above
    // succeeded) — it's dead weight the moment the connection is disconnected: reconnecting the
    // same workspace later goes through T7's callback, which creates a fresh connector_secret for
    // a fresh connection, not through any path that expects this row to still exist.
    await db.transaction(async (tx) => {
      await tx
        .update(schema.userConnector)
        .set({ disconnectedAt: new Date() })
        .where(eq(schema.userConnector.id, userConnectorId));

      const txSecretStore = createDevSecretStore({ db: tx });
      await txSecretStore.delete(userConnector.credentialsRef);
    });

    return c.json({ status: "disconnected" }, 200);
  });
