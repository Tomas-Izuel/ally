import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { db as defaultDb, schema } from "@ally/db";
import type { Database } from "@ally/db";

import { parseEnv } from "./env";
import type { ConnectorCredentials, SecretStore } from "./types";

/**
 * Structural subset of `Database` this store actually calls. Narrower than the full `Database`
 * type on purpose: `Database` includes `$client` (the raw Bun `SQL` connection), which a
 * transaction callback's `tx` parameter (`db.transaction(async (tx) => ...)`, drizzle-orm) does
 * NOT have — `tx` is otherwise fully query-builder-compatible. Typing against this narrower shape
 * lets a caller (T7's OAuth callback) pass `tx` in to get a transaction-scoped `SecretStore` (so a
 * `put` failure rolls back together with whatever `user_connector` write it's paired with),
 * without a structural mismatch on `$client`.
 */
type QueryClient = Pick<Database, "insert" | "update" | "delete" | "query">;

/** AES-256-GCM: 256-bit key, 96-bit IV (NIST SP 800-38D's recommended IV length for GCM). */
const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;

/**
 * `scheme_version` for this encryption scheme (AES-256-GCM, key from env). Bumped only if the
 * on-disk format changes (e.g. a future KMS envelope scheme) — `get` rejects any row whose
 * `scheme_version` it doesn't recognize rather than silently misinterpreting bytes.
 */
const SCHEME_VERSION = 1;

/**
 * Identifies which key encrypted a given row (T6 acceptance criteria: "key_id = identificador de
 * la clave activa, para rotación futura"). Dev has exactly one key (from
 * `CONNECTOR_SECRET_KEY`), so this is a constant today; it becomes meaningful once key
 * rotation/KMS key aliases exist and `get` needs to pick a decryption key by `key_id`.
 */
const DEV_KEY_ID = "dev-env-key";

const REF_PREFIX = "secret://connector/";

function buildRef(id: string): string {
  return `${REF_PREFIX}${id}`;
}

/** Throws a clear, non-leaking error if `ref` doesn't have the documented shape. */
function parseRef(ref: string): string {
  if (!ref.startsWith(REF_PREFIX)) {
    throw new Error(`[@ally/connector-core] Invalid credentials_ref (expected "${REF_PREFIX}{id}")`);
  }
  const id = ref.slice(REF_PREFIX.length);
  if (id.length === 0) {
    throw new Error(`[@ally/connector-core] Invalid credentials_ref (missing id after "${REF_PREFIX}")`);
  }
  return id;
}

function encrypt(key: Buffer, plaintext: string) {
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

function decrypt(key: Buffer, encrypted: { ciphertext: string; iv: string; authTag: string }): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));

  // Deliberately no `try/catch` here that could accidentally include `encrypted`/plaintext in a
  // rethrow — node:crypto's own GCM auth-tag-mismatch error ("Unsupported state or unable to
  // authenticate data") never includes plaintext or key material, so letting it propagate as-is
  // already satisfies "the token never appears in an error message" (verified in
  // secret-store.test.ts's decryption-failure case).
  const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "base64")), decipher.final()]);

  return plaintext.toString("utf8");
}

/**
 * Dev implementation of `SecretStore` (T6, arch §5.2, D-B): envelope encryption in Postgres rather
 * than AWS Secrets Manager (cost — see arch §5.2's cardinality comparison) or SSM. AES-256-GCM with
 * a key from `CONNECTOR_SECRET_KEY` (env), ciphertext/iv/authTag in `connector_secret` (T4).
 *
 * Production seam (not implemented here, see README "Production (KMS envelope)"): swap this class
 * for one that calls `kms:GenerateDataKey`/`kms:Decrypt` against a CMK instead of reading a raw key
 * from env — `SecretStore`'s interface and `connector_secret`'s columns (`key_id`, `scheme_version`)
 * are already shaped to make that a substitution, not a redesign.
 */
export class AesGcmSecretStore implements SecretStore {
  private readonly db: QueryClient;
  private readonly key: Buffer;
  private readonly keyId: string;

  constructor(params: { db: QueryClient; key: Buffer; keyId?: string }) {
    if (params.key.length !== KEY_LENGTH_BYTES) {
      throw new Error(
        `[@ally/connector-core] SecretStore key must be ${KEY_LENGTH_BYTES} bytes, got ${params.key.length}`,
      );
    }
    this.db = params.db;
    this.key = params.key;
    this.keyId = params.keyId ?? DEV_KEY_ID;
  }

  async put(userConnectorId: string, credentials: ConnectorCredentials, ref?: string): Promise<string> {
    const plaintext = JSON.stringify(credentials);
    const encrypted = encrypt(this.key, plaintext);

    if (ref !== undefined) {
      const id = parseRef(ref);
      const updated = await this.db
        .update(schema.connectorSecret)
        .set({
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
          keyId: this.keyId,
          schemeVersion: SCHEME_VERSION,
        })
        .where(
          and(
            eq(schema.connectorSecret.id, id),
            eq(schema.connectorSecret.userConnectorId, userConnectorId),
          ),
        )
        .returning({ id: schema.connectorSecret.id });

      if (updated.length === 0) {
        throw new Error(
          "[@ally/connector-core] SecretStore.put: no connector_secret row found for the given ref " +
            "and userConnectorId (update failed) — was the ref valid and did it belong to this connection?",
        );
      }
      return ref;
    }

    const inserted = await this.db
      .insert(schema.connectorSecret)
      .values({
        userConnectorId,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        keyId: this.keyId,
        schemeVersion: SCHEME_VERSION,
      })
      .returning({ id: schema.connectorSecret.id });

    const row = inserted[0];
    if (!row) {
      throw new Error("[@ally/connector-core] SecretStore.put: insert returned no row");
    }
    return buildRef(row.id);
  }

  async get(ref: string): Promise<ConnectorCredentials> {
    const id = parseRef(ref);
    const row = await this.db.query.connectorSecret.findFirst({
      where: (connectorSecret, { eq: eqCol }) => eqCol(connectorSecret.id, id),
    });

    if (!row) {
      throw new Error("[@ally/connector-core] SecretStore.get: no secret found for the given ref");
    }
    if (row.schemeVersion !== SCHEME_VERSION) {
      throw new Error(
        `[@ally/connector-core] SecretStore.get: unsupported scheme_version ${row.schemeVersion} ` +
          `(this implementation only handles ${SCHEME_VERSION})`,
      );
    }

    const plaintext = decrypt(this.key, {
      ciphertext: row.ciphertext,
      iv: row.iv,
      authTag: row.authTag,
    });

    return JSON.parse(plaintext) as ConnectorCredentials;
  }

  async delete(ref: string): Promise<void> {
    const id = parseRef(ref);
    await this.db.delete(schema.connectorSecret).where(eq(schema.connectorSecret.id, id));
  }
}

/**
 * Wires the dev `SecretStore` against the real `@ally/db` client (or a transaction — see
 * `QueryClient` above) and `process.env` — the fail-fast point for `CONNECTOR_SECRET_KEY` (calls
 * `parseEnv`, see `./env.ts`). This is what T7's OAuth callback calls with `tx` inside a
 * `db.transaction(...)` to get a transaction-scoped store, and what a future T8 discovery endpoint
 * calls with the plain `db` for a one-off read; tests instead build `AesGcmSecretStore` directly
 * (or pass overrides here) to control the key/db explicitly.
 */
export function createDevSecretStore(params?: {
  db?: QueryClient;
  env?: Record<string, string | undefined>;
}): SecretStore {
  const env = parseEnv(params?.env ?? process.env);
  const key = Buffer.from(env.CONNECTOR_SECRET_KEY, "hex");

  return new AesGcmSecretStore({ db: params?.db ?? defaultDb, key });
}
