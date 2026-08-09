import { eq } from "drizzle-orm";

import { createDevSecretStore } from "@ally/connector-core";
import { schema } from "@ally/db";

import type { ConnectorDeps } from "../deps";
import { env } from "./index";

/**
 * Exchange a Notion OAuth `code` for credentials and create-or-reconnect the `user_connector` — the
 * command behind `GET /api/connectors/notion/callback` (T7), extracted to a **Hono-free** service
 * (ADR 04 §6/R4). The route keeps everything at the HTTP boundary (state/CSRF verification, the
 * `error=`/`Missing state`/`Missing code` 4xx short-circuits); this service assumes `code` is
 * already present and the state already verified.
 *
 * Transactional create-or-reconnect (T7 reasoning): `connector_secret.user_connector_id` is a NOT
 * NULL FK (T4), so a secret can't exist before its `user_connector` row, but
 * `user_connector.credentials_ref` is also NOT NULL, so a brand-new row needs a placeholder ref
 * until `SecretStore.put` returns the real one. Both writes happen in one transaction; the secret
 * store is built against `tx` so a failure rolls everything back together. Re-authorizing an
 * already-active (user, connector, workspace) rotates the secret in place rather than violating
 * `connector_secret`'s UNIQUE(user_connector_id).
 */
export async function connectNotion(
  input: { userId: string; code: string },
  deps: ConnectorDeps,
): Promise<{ userConnectorId: string }> {
  const { userId, code } = input;
  const { db, resolveConnector } = deps;

  const connector = resolveConnector("notion");
  const credentials = await connector.exchangeCode({
    code,
    redirectUri: env.NOTION_CONNECTOR_REDIRECT_URI,
  });

  const notionConnectorRow = await db.query.connector.findFirst({
    where: (connectorTable, { eq: eqCol }) => eqCol(connectorTable.kind, "notion"),
  });
  if (!notionConnectorRow) {
    // Deployment/seed problem (T2's seed didn't run), not caller error → generic 500 via onError.
    throw new Error(
      "[connectors/notion] connector catalog row for kind=notion is missing — run `pnpm --filter @ally/db db:seed`",
    );
  }

  const workspaceId = credentials.workspaceId ?? null;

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

    const secretStore = createDevSecretStore({ db: tx });

    if (existing) {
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

  return { userConnectorId };
}
