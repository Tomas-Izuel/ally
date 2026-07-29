# @ally/connector-core

Minimal connector abstraction (T5, see
`docs/pipelines/2026-07-14-notion-connector/00-architecture.md` §5.3) plus its one real
implementation in this slice: the dev `SecretStore` (T6, arch §5.2).

## Layout

```
src/
  types.ts              # ConnectorCredentials, DiscoveredSubject, Connector, SecretStore (T5)
  types.test.ts          # type-level test for the above (T5)
  env.ts                 # CONNECTOR_SECRET_KEY fail-fast Zod schema (T6)
  env.test.ts             # T6
  secret-store.ts         # AesGcmSecretStore + createDevSecretStore (T6) — the one impl in this slice
  secret-store.test.ts    # integration test against real Postgres (T6)
  index.ts                # public entry: re-exports both ./types and ./secret-store
```

## What's here vs. what's not

- `ConnectorCredentials` — provider-agnostic credential shape (access/refresh token, workspace
  id/name, provider-specific `raw` extras). What `SecretStore` encrypts/decrypts at rest.
- `DiscoveredSubject` — a top-level object discovered by `Connector.listTopLevel`, **before** it's
  persisted as a `subject` row. Deliberately distinct from `SubjectCandidate` (`@ally/contracts`,
  T1), which carries the DB-assigned `id` — see the doc comment on `DiscoveredSubject` in
  `src/types.ts` for the full reasoning.
- `Connector` — `buildAuthorizationUrl`, `exchangeCode`, optional `refresh`, `listTopLevel` (an
  `AsyncIterable<DiscoveredSubject>`, not a `Promise<array>` — see the doc comment for why).
- `SecretStore` — `put`/`get`/`delete` over an opaque `credentials_ref` pointer
  (`secret://connector/{id}`). See "T5 → T6 interface amendment" below for `put`'s final signature.
- `AesGcmSecretStore` (T6) — the one implementation of `SecretStore` in this slice: AES-256-GCM,
  key from env, ciphertext in `connector_secret` (T4). `createDevSecretStore()` wires it to the real
  `@ally/db` client and `process.env`.

**Not here:** the Notion implementation of `Connector` (T7/T8), a KMS-backed `SecretStore`
(production seam, documented below, not implemented), `HierarchyStrategy` (retired by amendment
E3 — there is no role-tagged hierarchy tree in this design), and no dependency on Hono or the
Notion SDK.

## Why the `SecretStore` implementation lives here, not in `apps/api` or a new package

`connector-core` is already the named home for the connector abstraction and depends on nothing
Hono-specific — adding `@ally/db` as a dependency here (needed to read/write `connector_secret`)
doesn't change that; `@ally/db` has no HTTP-framework dependency either. A new package
(`@ally/secret-store`) would split one abstraction across two packages for a single interface with
a single implementation — exactly the "anti-over-abstraction" arch §5.3 warns against. `apps/api`
would work too, but then this package's own "not here" list (written in T5) would immediately be
wrong, and the implementation would live further from the interface it implements. Kept together.

## T5 → T6 interface amendment: `SecretStore.put`

T5's original signature was `put(credentials, ref?): Promise<string>`. T6 added a required
`userConnectorId` as the **first** parameter: `put(userConnectorId, credentials, ref?)`. Reason:
`connector_secret.user_connector_id` is a `NOT NULL` foreign key (T4) — a brand-new secret row
cannot be inserted without knowing which connection it belongs to, so `put` must receive that
context on the create path (`ref` omitted). It's required on the update path too (not just create),
both for a single consistent signature and so the implementation can verify the `ref` it was
handed truly belongs to the claimed `userConnectorId` before mutating it (see the `and(...)` in
`AesGcmSecretStore.put`). `get`/`delete` are unchanged — a `ref` alone is enough to look up or
remove a secret. See the doc comment on `SecretStore` in `src/types.ts` for the full reasoning.

## T7 typing amendment: `AesGcmSecretStore`/`createDevSecretStore` accept a `QueryClient`, not `Database`

Small, non-interface change made while wiring T7's OAuth callback: `db` was typed as the full
`Database` (`@ally/db`'s exported type, which includes `$client`, the raw Bun `SQL` connection).
`db.transaction(async (tx) => ...)` (drizzle-orm)'s `tx` parameter is otherwise fully
query-builder-compatible but does **not** have `$client`, so passing `tx` in to get a
transaction-scoped `SecretStore` (needed so a `put` failure rolls back together with whatever
`user_connector` write it's paired with — see the T7 dev log) failed to typecheck against the
stricter `Database` type. Fixed by narrowing the parameter to `type QueryClient = Pick<Database,
"insert" | "update" | "delete" | "query">` — the exact subset `secret-store.ts` calls — which both
`Database` and `PgTransaction` satisfy. No change to the public `SecretStore` interface or to any
call site outside this file.

## Encryption scheme (dev)

- **Algorithm:** AES-256-GCM (`node:crypto`, available natively in Bun).
- **Key:** `CONNECTOR_SECRET_KEY`, 32 bytes, **hex-encoded** (64 characters) — chosen because
  `openssl rand -hex 32` produces it directly, no base64 padding/URL-safety edge cases.
- **IV:** 12 random bytes (96 bits — GCM's recommended IV length) generated fresh per `put`, never
  reused.
- **Plaintext:** `JSON.stringify(credentials)` (the whole `ConnectorCredentials` object) before
  encrypting — not individual fields.
- **Stored per row (`connector_secret`, T4):** `ciphertext`/`iv`/`authTag`, all base64; `key_id`
  (which key encrypted this row — a constant, `"dev-env-key"`, today; meaningful once rotation
  exists); `scheme_version` (`1` for this AES-GCM scheme — `get` rejects any other version rather
  than guessing how to decode it).
- **Never logged:** no code path in `secret-store.ts` logs `credentials`, plaintext, ciphertext, or
  the key. Errors reference `ref`/ids only. Verified by a dedicated test that corrupts a row's
  `authTag` to force a GCM authentication failure and asserts the resulting error message doesn't
  contain the plaintext token (`secret-store.test.ts`).

## Production seam — KMS envelope encryption (NOT implemented here)

Per arch §5.2 (decision D-B), production replaces the env-key AES-GCM scheme with a **KMS
envelope**:

1. One CMK (customer master key) in KMS, created once.
2. On `put`: call `kms:GenerateDataKey` against that CMK to get a fresh **data key** (plaintext +
   ciphertext blob). Encrypt `credentials` locally with the plaintext data key (same AES-256-GCM
   scheme as dev), then store the **encrypted data key blob** alongside `ciphertext`/`iv`/`authTag`
   (a new column, e.g. `encrypted_data_key`, would be added — not in this slice's `connector_secret`
   shape). Discard the plaintext data key immediately after use.
3. On `get`: call `kms:Decrypt` on the stored encrypted data key blob to recover the plaintext data
   key, then AES-GCM-decrypt `ciphertext` with it.
4. `key_id` becomes the CMK's key ID/alias (supports rotation: old rows keep decrypting via their
   stored encrypted data key + whichever CMK version produced it); `scheme_version` bumps to `2` to
   mark "KMS envelope" rows vs. `1` ("env AES-GCM" rows), so `get` can branch on it instead of
   guessing.

**IAM (per arch §1's verified environment — no RDS/ECS yet, EC2 + Docker is the deploy target):**
the `noeticai-ec2-role` running `apps/api` in production needs, scoped to the one CMK:

```json
{
  "Effect": "Allow",
  "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
  "Resource": "arn:aws:kms:<region>:<account-id>:key/<cmk-id>"
}
```

No `kms:Encrypt`/`kms:CreateKey`/`kms:*` beyond those two actions — least privilege.
`GenerateDataKey` covers `put`; `Decrypt` covers `get` (unwrapping the stored data key). Scoping to
just these two verbs, rather than a broader `kms:*`, is intentional, not an oversight.

**What does NOT change between dev and prod:** the `SecretStore` interface, `connector_secret`'s
`ciphertext`/`iv`/`authTag` columns and their base64 encoding, and the `secret://connector/{id}`
`credentials_ref` shape. Only where the encryption *key itself* comes from changes.

## Key rotation (dev, today)

There is no rotation implemented — `CONNECTOR_SECRET_KEY` is one static key for this slice.
Changing its value in a running environment makes every existing `connector_secret` row
undecryptable (their `iv`/`authTag`/`ciphertext` were produced under the old key) — there is no
migration path for that today. If rotation becomes necessary before KMS lands, the shape to reuse is
already here: `key_id` distinguishes which key encrypted a row, so a rotation would mean accepting
multiple keys in `get` (looked up by `key_id`) while `put` always encrypts under the newest one.

## Testing

`types.test.ts` (T5) constructs fake objects typed as each exported interface and asserts trivial
runtime behavior on them — this repo has no dedicated type-testing library (`tsd`/`expect-type`),
so the convention is: `bun run typecheck` (`tsc --noEmit`) is the actual gate against shape drift
(verified in T5 by temporarily removing `types.ts` and confirming `Cannot find module` errors),
while `bun test` proves the fakes behave the way their declared type promises.

`env.test.ts` (T6) is a pure unit test (no DB), same pattern as `packages/auth/src/env.test.ts`.

`secret-store.test.ts` (T6) needs a live Postgres — same style as
`packages/auth/src/session.integration.test.ts` (env vars set via `??=` in `beforeAll`, dynamic
`import()`s so nothing touches a DB connection or reads `CONNECTOR_SECRET_KEY` before those vars
exist). Each test that performs a bare (no-`ref`) `put` seeds its own fresh `user_connector` row —
sharing one across tests would collide with `connector_secret`'s own
`UNIQUE(user_connector_id)` constraint (T4), which is correct behavior, not a bug, but means "one
connection per independent-create test case" is the right fixture shape.

```bash
docker compose up -d                                  # from the repo root — Postgres must be healthy
pnpm --filter @ally/db db:migrate                      # T2/T3/T4 tables must exist
pnpm --filter @ally/db db:seed                         # connector kind=notion must exist (looked up by the test)
pnpm --filter @ally/connector-core typecheck
pnpm --filter @ally/connector-core test
```

## Setup

```bash
cp packages/connector-core/.env.example packages/connector-core/.env
# CONNECTOR_SECRET_KEY=$(openssl rand -hex 32)
```
