import { eq, getTableColumns } from "drizzle-orm";

import type { ConnectorKind } from "@ally/contracts";
import { db, schema } from "@ally/db";

/**
 * Shared tenant-isolation lookup for connector-agnostic endpoints (T9: candidates, list, sync,
 * disconnect). Same "don't leak existence" reasoning established in T8's original sync endpoint: a
 * nonexistent id, someone else's connection, and a malformed id must all be indistinguishable to
 * the caller (`findOwnedUserConnector` returning `null` for all three lets every route respond
 * with the same generic 404).
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export type OwnedUserConnector = typeof schema.userConnector.$inferSelect & {
  /** The connector catalog row's `kind` (joined in) — lets a caller (e.g. sync's
   * `resolveConnector(kind)`, `./registry.ts`) dispatch to the right `Connector` implementation
   * without a second query. */
  kind: ConnectorKind;
};

/**
 * Resolves a `user_connector` row (joined with its `connector` catalog row for `kind`) iff it
 * exists, is owned by `userId`, and (when `requireActive`) is not soft-disconnected.
 * `requireActive` is per-endpoint: sync and disconnect both treat an already-disconnected
 * connection as 404, since neither is a meaningful operation on a torn-down connection. Candidates
 * listing passes `requireActive: false` — viewing previously-discovered subjects for a
 * since-disconnected connector is a valid read (the `subject` rows themselves are never deleted,
 * only `deleted_at`-marked per P10, and that's an orthogonal concern to the connector's own
 * connected/disconnected state).
 *
 * Validates the id's UUID shape before ever querying Postgres — passing a malformed UUID literal
 * straight to `eq(uc.id, ...)` on a `uuid` column throws a raw Postgres type-cast error (500), a
 * different (and leakier) failure mode than "not found" (404).
 */
export async function findOwnedUserConnector(params: {
  userConnectorId: string;
  userId: string;
  requireActive: boolean;
}): Promise<OwnedUserConnector | null> {
  if (!isValidUuid(params.userConnectorId)) {
    return null;
  }

  const rows = await db
    .select({ ...getTableColumns(schema.userConnector), kind: schema.connector.kind })
    .from(schema.userConnector)
    .innerJoin(schema.connector, eq(schema.userConnector.connectorId, schema.connector.id))
    .where(eq(schema.userConnector.id, params.userConnectorId));

  const row = rows[0];

  if (!row || row.userId !== params.userId) {
    return null;
  }

  if (params.requireActive && row.disconnectedAt) {
    return null;
  }

  return row;
}
