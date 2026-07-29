import { eq } from "drizzle-orm";

import { createDevSecretStore } from "@ally/connector-core";
import { schema } from "@ally/db";

import { NotFound } from "../lib/errors";
import type { ConnectorDeps } from "./deps";
import { findOwnedUserConnector } from "./ownership";

/**
 * Soft-disconnect a connection — the command behind `DELETE /api/connectors/:id` (T9), extracted to
 * a **Hono-free** service (ADR 04 §6/R3). Ownership → `NotFound` (mapped to 404 by `app.onError`).
 *
 * Best-effort remote token revoke: reading the credential AND the revoke call are both wrapped so
 * neither can block the local disconnect, which must always succeed once ownership is confirmed.
 * Only that an attempt failed is logged, never the token. The local `connector_secret` is then
 * deleted unconditionally (dead weight once disconnected — reconnecting goes through a fresh T7
 * callback), inside the same transaction as the `disconnected_at` write. The delete must run on the
 * transaction handle, so a tx-scoped `SecretStore` is built here rather than using the db-scoped one
 * from `deps`.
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
