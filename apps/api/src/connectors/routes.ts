import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { createDevSecretStore } from "@ally/connector-core";
import { ConnectorSummary, SubjectCandidate, SubjectCandidatesResponse, SyncResult } from "@ally/contracts";
import { db, schema } from "@ally/db";

import { requireAuth, type AuthVariables } from "../middleware/require-auth";
import { connectorDeps } from "./deps";
import { findOwnedUserConnector } from "./ownership";
import { resolveConnector } from "./registry";
import { syncConnectorSubjects } from "./sync.service";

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
    // Thin handler (ADR 04 §6/R2): all orchestration + the transaction live in the Hono-free
    // `syncConnectorSubjects` service (reusable by a future job worker). Ownership failures throw
    // `NotFound` inside the service and are mapped to 404 by `app.onError` — no status branching
    // here. The route's only jobs: take validated inputs and map the domain result to the wire
    // contract (`SyncResult.parse`).
    const result = await syncConnectorSubjects(
      { userConnectorId: c.req.param("userConnectorId"), userId: c.get("userId") },
      connectorDeps,
    );

    return c.json(SyncResult.parse(result), 200);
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
