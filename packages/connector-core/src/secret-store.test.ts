import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";

import type { db as Db, schema as Schema } from "@ally/db";
import type { ConnectorCredentials, SecretStore } from "./types";

/**
 * T6 integration test — the dev `SecretStore` (AES-256-GCM, `connector_secret`) against a real
 * Postgres. Same style as `packages/auth/src/session.integration.test.ts`: env vars set via `??=`
 * in `beforeAll`, then a dynamic `import("@ally/db")`/`import("./secret-store")` so nothing tries
 * to open a DB connection or read `CONNECTOR_SECRET_KEY` before those env vars exist.
 *
 * Requires the docker-compose Postgres up (`docker compose up -d`) — same DB the T2/T3/T4
 * migrations already applied to (`connector`, `user_connector`, `subject`, `connector_secret`
 * tables must exist, and the T2 seed — `connector` row with `kind='notion'` — must have run).
 *
 * Each test that performs a bare (no-`ref`) `put` gets its own freshly-inserted `user_connector`
 * row via `createUserConnector()` below, rather than sharing one across tests. Sharing one would
 * make every test after the first collide with `connector_secret`'s own
 * `UNIQUE(user_connector_id)` constraint (T4) — which is the constraint doing exactly its job, not
 * a bug, but it means "one connection per independent-create test case" is the correct fixture
 * shape, mirroring how a real connection only ever gets one secret created for it (T7's OAuth
 * callback), with rotation going through the `ref`-update path instead.
 */
describe("@ally/connector-core AesGcmSecretStore (real Postgres, T6)", () => {
  let db: typeof Db;
  let schema: typeof Schema;
  let createDevSecretStore: typeof import("./secret-store").createDevSecretStore;
  let store: SecretStore;

  const seededUserId = crypto.randomUUID();
  const seededEmail = `t6-seed-${seededUserId}@example.test`;
  let notionConnectorId: string;

  const credentials: ConnectorCredentials = {
    accessToken: "t6-secret-access-token-do-not-leak-me",
    refreshToken: "t6-secret-refresh-token-do-not-leak-me",
    workspaceId: "workspace-t6",
    workspaceName: "T6 Test Workspace",
    raw: { bot_id: "bot-t6" },
  };

  async function createUserConnector(workspaceId: string): Promise<string> {
    const [row] = await db
      .insert(schema.userConnector)
      .values({
        userId: seededUserId,
        connectorId: notionConnectorId,
        credentialsRef: "secret://connector/placeholder-until-put",
        workspaceId,
      })
      .returning({ id: schema.userConnector.id });
    return row!.id;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL ??= "postgres://user:password@localhost:5432/ally";
    process.env.CONNECTOR_SECRET_KEY ??= "ab".repeat(32);

    ({ db, schema } = await import("@ally/db"));
    ({ createDevSecretStore } = await import("./secret-store"));

    store = createDevSecretStore();

    await db.insert(schema.user).values({
      id: seededUserId,
      name: "T6 Secret Store Seed",
      email: seededEmail,
      emailVerified: true,
    });

    const notionConnector = await db.query.connector.findFirst({
      where: (connectorTable, { eq: eqCol }) => eqCol(connectorTable.kind, "notion"),
    });
    if (!notionConnector) {
      throw new Error("T2 seed (connector kind=notion) not found — run `pnpm --filter @ally/db db:seed`");
    }
    notionConnectorId = notionConnector.id;
  });

  afterAll(async () => {
    // ON DELETE CASCADE (user -> user_connector -> connector_secret, T3/T4) removes every row this
    // test created — every `createUserConnector` call and its resulting `connector_secret` — in
    // one delete.
    await db.delete(schema.user).where(eq(schema.user.id, seededUserId));
  });

  it("put -> get roundtrips to identical credentials", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-roundtrip");

    const ref = await store.put(userConnectorId, credentials);
    const roundtripped = await store.get(ref);

    expect(roundtripped).toEqual(credentials);
  });

  it("credentials_ref has the documented secret://connector/{id} shape", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-ref-shape");

    const ref = await store.put(userConnectorId, credentials);

    expect(ref).toMatch(/^secret:\/\/connector\/[0-9a-f-]{36}$/);
  });

  it("the stored ciphertext/iv/authTag never contain the plaintext token", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-no-plaintext");

    const ref = await store.put(userConnectorId, credentials);
    const id = ref.replace("secret://connector/", "");

    const row = await db.query.connectorSecret.findFirst({
      where: (connectorSecret, { eq: eqCol }) => eqCol(connectorSecret.id, id),
    });

    expect(row).toBeDefined();
    expect(row!.ciphertext).not.toContain(credentials.accessToken);
    expect(row!.ciphertext).not.toContain(credentials.refreshToken!);
    expect(row!.iv).not.toContain(credentials.accessToken);
    expect(row!.authTag).not.toContain(credentials.accessToken);
    // Sanity: the row really did persist an encrypted blob, not an empty/placeholder value.
    expect(row!.ciphertext.length).toBeGreaterThan(0);
  });

  it("put with an existing ref updates the row in place — no second row for the same connection", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-update-in-place");

    const firstRef = await store.put(userConnectorId, credentials);

    const updatedCredentials: ConnectorCredentials = {
      ...credentials,
      accessToken: "t6-rotated-access-token-do-not-leak-me",
    };
    const secondRef = await store.put(userConnectorId, updatedCredentials, firstRef);

    expect(secondRef).toBe(firstRef);

    const rows = await db.query.connectorSecret.findMany({
      where: (connectorSecret, { eq: eqCol }) => eqCol(connectorSecret.userConnectorId, userConnectorId),
    });
    expect(rows).toHaveLength(1);

    const refetched = await store.get(firstRef);
    expect(refetched.accessToken).toBe(updatedCredentials.accessToken);
  });

  it("delete removes the row", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-delete");

    const ref = await store.put(userConnectorId, credentials);
    await store.delete(ref);

    await expect(store.get(ref)).rejects.toThrow();
  });

  it("get of a ref that never existed fails with a clear, non-leaking error", async () => {
    const bogusRef = `secret://connector/${crypto.randomUUID()}`;

    await expect(store.get(bogusRef)).rejects.toThrow(/no secret found/i);
  });

  it("a decryption failure's error message never contains the plaintext token", async () => {
    const userConnectorId = await createUserConnector("workspace-t6-decrypt-failure");

    const ref = await store.put(userConnectorId, credentials);
    const id = ref.replace("secret://connector/", "");

    // Corrupt the stored auth tag directly (bypassing the store) to force a GCM authentication
    // failure on the next `get` — proves that even an error path never surfaces the plaintext.
    await db
      .update(schema.connectorSecret)
      .set({ authTag: Buffer.from("0".repeat(32), "hex").toString("base64") })
      .where(eq(schema.connectorSecret.id, id));

    let thrown: unknown;
    try {
      await store.get(ref);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).not.toContain(credentials.accessToken);
    expect(message).not.toContain(credentials.refreshToken!);
  });
});
