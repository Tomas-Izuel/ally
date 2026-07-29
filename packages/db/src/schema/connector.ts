import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

/**
 * `connector_kind` / `node_type` — SQL enums for the connector domain (T1/T2, see
 * docs/pipelines/2026-07-14-notion-connector/00-architecture.md §5.5/§5.6). These mirror
 * `ConnectorKind`/`NodeType` from `@ally/contracts` (packages/contracts/src/connector.ts) 1:1 —
 * same values, same order. Keep both in sync if either changes.
 *
 * No `node_role` — retired by amendment E3 (arch §2/§6): there is no role-tagged hierarchy tree
 * in the adopted design, only flat top-level `subject` candidates (T4).
 */
export const connectorKind = pgEnum("connector_kind", ["notion", "gdrive"]);
export const nodeType = pgEnum("node_type", ["page", "database", "folder", "file"]);

/**
 * `connector` — static config/catalog row per connector kind (one row per kind, e.g. `notion`),
 * seeded via `bun run db:seed` (see packages/db/README.md). This is distinct from
 * `user_connector` (T3), which is the per-user, per-workspace credential pointer that references
 * this table.
 */
export const connector = pgTable("connector", {
  id: uuid("id").primaryKey().defaultRandom(),
  // `unique()` is what makes the T2 seed's `ON CONFLICT DO NOTHING` idempotent — this is a
  // catalog table, one row per kind, so a duplicate `kind` is never valid.
  kind: connectorKind("kind").notNull().unique(),
  name: text("name"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

/**
 * `user_connector` — per-user, per-workspace connection to a `connector` (T3, arch §5.5, data-model
 * §2). One row per (user, connector, workspace); a student with several Notion workspaces gets
 * several rows. `credentials_ref` is an opaque pointer into the `SecretStore` (T6,
 * `connector_secret`) — it is NEVER the raw OAuth token; the token never lives in this table or
 * anywhere else in plaintext.
 *
 * Timestamps use plain `timestamp` (no timezone), matching the T2 decision to keep `timestamp`
 * (not `timestamptz`) as this domain's convention — see the T2 dev log entry in
 * docs/pipelines/2026-07-14-notion-connector/02-development-backend.md. This intentionally
 * diverges from the `timestamptz` label used in docs/architecture/01-data-model.md §2 for this
 * same table; the approved domain convention wins.
 *
 * No `strategy_name`/`strategy_version`: the Rev 2 task doc listed them "for data-model
 * compatibility", but the newer data-model Rev 3 (changelog E3) explicitly retired them along with
 * the strategy engine — see docs/architecture/01-data-model.md §2. Including them here would be
 * dead columns from day one, so they're omitted.
 */
export const userConnector = pgTable(
  "user_connector",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connector.id),
    credentialsRef: text("credentials_ref").notNull(),
    syncCursor: text("sync_cursor"),
    workspaceId: text("workspace_id"),
    workspaceName: text("workspace_name"),
    lastSyncedAt: timestamp("last_synced_at"),
    disconnectedAt: timestamp("disconnected_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("user_connector_userId_idx").on(table.userId),
    // Partial unique index (not a plain UNIQUE constraint — Postgres constraints can't carry a
    // WHERE clause): lets a student reconnect the same workspace after disconnecting it, since a
    // soft-disconnected row (disconnected_at IS NOT NULL) no longer counts toward the uniqueness
    // check.
    uniqueIndex("user_connector_active_unique")
      .on(table.userId, table.connectorId, table.workspaceId)
      .where(sql`${table.disconnectedAt} IS NULL`),
  ],
);

/**
 * `subject` — candidate/imported "materia" discovered from a connector's top-level objects (T4,
 * arch §5.4/§5.5, data-model §3, amendments E1/E3/E4). Slim by design: **no** `hierarchy_node_id`
 * (E3 retired the role-tagged hierarchy tree) — a subject is a flat row keyed by
 * `(user_connector_id, external_id)`, discovered and upserted synchronously by T8's
 * `discoverSubjects`. Ownership chain is `subject → user_connector → user`; `user_id` is a
 * denormalized tenant column (present on every domain table per D4) but the FK a row can never
 * outlive is `user_connector_id` (cascade), since a subject cannot exist without the connection
 * that discovered it.
 *
 * `imported=false` rows are exactly the "candidates" T9's
 * `GET /subjects/candidates` returns; `imported=true` is set once the student confirms one (a
 * future slice — this slice never flips it).
 *
 * `processingStatus` is `text` + a `CHECK` constraint, **not** the `processing_status` SQL enum
 * from docs/architecture/01-data-model.md §0 — deliberately, per the T4 task doc's own
 * recommendation: that enum's later values (`inferring`/`embedding`/`matching`/`ready`) belong to
 * future AI-gated slices (syllabus inference, embeddings, atom matching) that don't exist yet in
 * this codebase. Dragging in the full enum now would commit to phases this slice never touches.
 * The `text`+`CHECK` values mirror the enum 1:1 (with E3's `mapping`→`discovering` rename already
 * applied) so promoting to a real `processing_status` enum later is a mechanical, additive change
 * (no value renumbering, no data migration beyond `ALTER COLUMN ... TYPE`).
 *
 * Timestamps: plain `timestamp`, no timezone — same domain convention fixed in T2/T3 (see the dev
 * log), diverging intentionally from the `timestamptz` label in data-model §3.
 */
export const subject = pgTable(
  "subject",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    userConnectorId: uuid("user_connector_id")
      .notNull()
      .references(() => userConnector.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    externalParentId: text("external_parent_id"),
    nodeType: nodeType("node_type").notNull(),
    name: text("name").notNull(),
    imported: boolean("imported").notNull().default(false),
    processingStatus: text("processing_status").notNull().default("pending"),
    lastSyncedAt: timestamp("last_synced_at"),
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    // Plain (non-partial) unique — the T8 upsert keys off this pair regardless of `deleted_at`,
    // so a re-discovered subject "undeletes" the existing row instead of colliding with it.
    unique("subject_user_connector_external_unique").on(table.userConnectorId, table.externalId),
    index("subject_userConnectorId_idx")
      .on(table.userConnectorId)
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "subject_processing_status_check",
      sql`${table.processingStatus} in ('pending','discovering','inferring','embedding','matching','ready','error')`,
    ),
  ],
);

/**
 * `connector_secret` — ciphertext backend for the dev `SecretStore` (T6, arch §5.2). Envelope
 * encryption at rest: AES-256-GCM with a key from env (`CONNECTOR_SECRET_KEY`), `iv`/`authTag`
 * stored alongside the ciphertext so decryption doesn't depend on anything but this row + the env
 * key. `credentials_ref` on `user_connector` is an opaque pointer of the form
 * `secret://connector/{id}`, where `{id}` is this table's own PK — never the raw token.
 *
 * All five payload columns are `NOT NULL`: a `connector_secret` row is only ever written as one
 * atomic unit by `SecretStore.put` (T6) — there's no valid partial/in-progress state to represent,
 * so nullable columns here would only hide a bug.
 *
 * `UNIQUE(user_connector_id)` — one secret per connection. This isn't explicitly required by the
 * T4 task doc's acceptance criteria (it asks to "evaluate against how T6's SecretStore.put/get will
 * use it"), so the reasoning is spelled out here for T6 to confirm: `credentials_ref` lives on
 * `user_connector` and nothing in T7/T8's design describes updating that pointer after the initial
 * OAuth callback (T8's token-refresh path re-authenticates the *same* connection, it doesn't create
 * a new one). That means `SecretStore.put` on refresh must UPDATE the existing row in place (same
 * id, same `credentials_ref`), not insert a second one — so at most one row per `user_connector_id`
 * is the only valid state, and the constraint makes that invariant enforced rather than assumed. If
 * T6 designs `put` differently (e.g. always inserts, rotates the ref), this constraint should be
 * revisited then.
 */
export const connectorSecret = pgTable(
  "connector_secret",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userConnectorId: uuid("user_connector_id")
      .notNull()
      .references(() => userConnector.id, { onDelete: "cascade" }),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    keyId: text("key_id").notNull(),
    schemeVersion: integer("scheme_version").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [unique("connector_secret_user_connector_unique").on(table.userConnectorId)],
);
