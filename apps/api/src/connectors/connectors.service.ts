import { eq, inArray } from "drizzle-orm";

import type { DiscoveredSubject } from "@ally/connector-core";
import { createDevSecretStore } from "@ally/connector-core";
import type { ConnectorKind } from "@ally/contracts";
import { schema } from "@ally/db";

import { NotFound } from "../lib/errors";
import type { ConnectorDeps } from "./deps";
import { discoverSubjects } from "./notion/discover";
import { findOwnedUserConnector } from "./ownership";

/**
 * The connector-agnostic application service (ADR 04 §6, R5 consolidation): every operation on a
 * `user_connector` that isn't specific to one connector kind — sync, disconnect, and the two GET
 * reads (candidates, list) — lives here as one **Hono-free** module, so a connector-specific service
 * (e.g. `notion/connect.service.ts`) or a future job worker can call any of them directly. Commands
 * (`syncConnectorSubjects`, `disconnectConnector`) own their `db.transaction`; reads
 * (`listSubjectCandidates`, `listConnections`) don't need one. All four resolve tenancy the same way
 * — `findOwnedUserConnector` returning `null` (nonexistent id / someone else's connection / malformed
 * UUID, indistinguishable on purpose) is translated to a thrown `NotFound`, mapped to 404 by the
 * single `app.onError` — `./routes.ts` never branches on it. Every function returns a plain domain
 * object/row, never the wire contract shape — `.parse`-ing into `@ally/contracts` types stays in the
 * route.
 *
 * Previously two files (`sync.service.ts`, `disconnect.service.ts`, both now deleted) — merged here
 * per the user's R5 decision so all connector-agnostic logic has one home instead of one file per
 * verb.
 */

/**
 * Plain domain result of one sync run: the service returns this, never the wire shape — the route
 * maps it through `SyncResult.parse`. A worker consuming the same service just uses the object
 * directly.
 */
export interface SyncResultData {
  topLevelSeen: number;
  subjectsUpserted: number;
  subjectsDeleted: number;
  warnings: string[];
}

/**
 * Discover a connector's top-level subjects and reconcile them into `subject` rows — the command
 * behind `POST /api/connectors/:id/sync`. `requireActive: true` — syncing an already-disconnected
 * connection isn't a defined operation (404, not a no-op 200): there's nothing live to discover
 * against.
 */
export async function syncConnectorSubjects(
  input: { userConnectorId: string; userId: string },
  deps: ConnectorDeps,
): Promise<SyncResultData> {
  const { userConnectorId, userId } = input;
  const { db, secretStore, resolveConnector } = deps;

  const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: true });
  if (!userConnector) {
    throw new NotFound();
  }

  // Dispatch by kind: resolveConnector throws for an unmapped kind, an impossible state today (only
  // "notion" is seeded) — that surfaces as a generic 500 via onError, correctly, since it isn't
  // something the caller did wrong.
  const connector = resolveConnector(userConnector.kind);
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

  // Pure planning (T8): no I/O inside discoverSubjects — that's what makes it reusable by a worker.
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

    // Advisory watermark only (arch §3.3): Notion has no real delta token, so every sync is a full
    // re-discovery and `sync_cursor` is never read back to filter — stored so a future incremental
    // search has something to read without a schema change. Left untouched when nothing was found.
    await tx
      .update(schema.userConnector)
      .set({
        lastSyncedAt: new Date(),
        ...(latestEditedTime ? { syncCursor: latestEditedTime } : {}),
      })
      .where(eq(schema.userConnector.id, userConnectorId));
  });

  return {
    topLevelSeen: discovered.length,
    subjectsUpserted: plan.upserts.length,
    subjectsDeleted: plan.deleteIds.length,
    warnings: plan.warnings,
  };
}

/**
 * Soft-disconnect a connection — the command behind `DELETE /api/connectors/:id`. Best-effort remote
 * token revoke: reading the credential AND the revoke call are both wrapped so neither can block the
 * local disconnect, which must always succeed once ownership is confirmed. Only that an attempt
 * failed is logged, never the token. The local `connector_secret` is then deleted unconditionally
 * (dead weight once disconnected — reconnecting goes through a fresh OAuth callback), inside the same
 * transaction as the `disconnected_at` write. The delete must run on the transaction handle, so a
 * tx-scoped `SecretStore` is built here rather than using the db-scoped one from `deps`.
 */
export async function disconnectConnector(
  input: { userConnectorId: string; userId: string },
  deps: ConnectorDeps,
): Promise<void> {
  const { userConnectorId, userId } = input;
  const { db, secretStore, resolveConnector } = deps;

  const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: true });
  if (!userConnector) {
    throw new NotFound();
  }

  try {
    const connector = resolveConnector(userConnector.kind);
    const credentials = await secretStore.get(userConnector.credentialsRef);
    await connector.revoke?.(credentials);
  } catch (err) {
    console.warn(
      "[connectors] best-effort token revoke failed during disconnect (continuing):",
      err instanceof Error ? err.message : "unknown error",
    );
  }

  await db.transaction(async (tx) => {
    await tx
      .update(schema.userConnector)
      .set({ disconnectedAt: new Date() })
      .where(eq(schema.userConnector.id, userConnectorId));

    const txSecretStore = createDevSecretStore({ db: tx });
    await txSecretStore.delete(userConnector.credentialsRef);
  });
}

/** One candidate `subject` row (domain shape, not the `SubjectCandidate` wire contract). */
export interface SubjectCandidateRow {
  id: string;
  externalId: string;
  name: string;
  nodeType: (typeof schema.subject.$inferSelect)["nodeType"];
}

/**
 * Candidate `subject` rows for one connection (`imported=false`, not soft-deleted) — the read behind
 * `GET /:userConnectorId/subjects/candidates`. `requireActive: false` — a disconnected connection's
 * previously-discovered candidates are still a valid read (`subject` rows aren't deleted on
 * disconnect); unlike sync/disconnect, "viewing candidates" isn't an operation on the live
 * connection.
 */
export async function listSubjectCandidates(
  input: { userConnectorId: string; userId: string },
  deps: ConnectorDeps,
): Promise<SubjectCandidateRow[]> {
  const { userConnectorId, userId } = input;
  const { db } = deps;

  const userConnector = await findOwnedUserConnector({ userConnectorId, userId, requireActive: false });
  if (!userConnector) {
    throw new NotFound();
  }

  const rows = await db.query.subject.findMany({
    where: (subjectTable, { and, eq: eqCol, isNull }) =>
      and(
        eqCol(subjectTable.userConnectorId, userConnectorId),
        eqCol(subjectTable.imported, false),
        isNull(subjectTable.deletedAt),
      ),
  });

  return rows.map((row) => ({
    id: row.id,
    externalId: row.externalId,
    name: row.name,
    nodeType: row.nodeType,
  }));
}

/** One connection summary row (domain shape, not the `ConnectorSummary` wire contract). */
export interface ConnectionRow {
  id: string;
  kind: ConnectorKind;
  workspaceName: string | null;
  lastSyncedAt: Date | null;
  disconnectedAt: Date | null;
}

/**
 * Every `user_connector` owned by `userId` (active and disconnected alike), joined with its catalog
 * `kind` — the read behind `GET /`. No `findOwnedUserConnector` needed here: the `WHERE userId = ...`
 * clause IS the tenant filter for a listing (there's no single-row ownership check to make).
 */
export async function listConnections(input: { userId: string }, deps: ConnectorDeps): Promise<ConnectionRow[]> {
  const { db } = deps;

  return db
    .select({
      id: schema.userConnector.id,
      kind: schema.connector.kind,
      workspaceName: schema.userConnector.workspaceName,
      lastSyncedAt: schema.userConnector.lastSyncedAt,
      disconnectedAt: schema.userConnector.disconnectedAt,
    })
    .from(schema.userConnector)
    .innerJoin(schema.connector, eq(schema.userConnector.connectorId, schema.connector.id))
    .where(eq(schema.userConnector.userId, input.userId));
}
