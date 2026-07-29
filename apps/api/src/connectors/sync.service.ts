import { eq, inArray } from "drizzle-orm";

import type { DiscoveredSubject } from "@ally/connector-core";
import { schema } from "@ally/db";

import { NotFound } from "../lib/errors";
import type { ConnectorDeps } from "./deps";
import { discoverSubjects } from "./notion/discover";
import { findOwnedUserConnector } from "./ownership";

/**
 * Plain domain result of one sync run (ADR 04 §6): the service returns this, never the wire shape —
 * the route maps it through `SyncResult.parse`. A worker consuming the same service just uses the
 * object directly.
 */
export interface SyncResultData {
  topLevelSeen: number;
  subjectsUpserted: number;
  subjectsDeleted: number;
  warnings: string[];
}

/**
 * Discover a connector's top-level subjects and reconcile them into `subject` rows — the command
 * behind `POST /api/connectors/:id/sync` (T8), extracted to a **Hono-free** service (ADR 04 §6/R2)
 * so it's reusable by the future async job worker (arch §5.7) and unit-testable with fake `deps`.
 *
 * Ownership lives here, not in the route: `findOwnedUserConnector` (Hono-free, returns `null`) is
 * translated to a thrown `NotFound`, which `app.onError` maps to an identical 404 for a
 * nonexistent id, someone else's connection, or a malformed id (tenancy non-enumeration). The
 * service owns its `db.transaction`; the route never opens one.
 */
export async function syncConnectorSubjects(
  input: { userConnectorId: string; userId: string },
  deps: ConnectorDeps,
): Promise<SyncResultData> {
  const { userConnectorId, userId } = input;
  const { db, secretStore, resolveConnector } = deps;

  // Same active-only rule as disconnect: syncing an already-disconnected connection isn't a defined
  // operation (404, not a no-op 200) — there's nothing live to discover against.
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
