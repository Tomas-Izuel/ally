# @ally/db

Shared Postgres data-access layer for the ally monorepo. Runs
[Drizzle ORM](https://orm.drizzle.team) on Bun's native Postgres client
(`drizzle-orm/bun-sql`, i.e. `Bun.sql`/`SQL` from `"bun"`) — see
`docs/pipelines/2026-07-12-db-access-orm-vs-bun-sql/00-architecture.md`
for the full decision record.

**Status:** first tables landed — the better-auth schema (`user`/`session`/`account`/
`verification`, generated, not hand-written; see `packages/auth/README.md`). No domain
tables yet (see `src/schema/index.ts`).

**`drizzle-kit generate`/`migrate` need a Node-compatible Postgres driver** as a
devDependency purely for the CLI's own DB connection — this is unrelated to the app's
runtime driver, which stays on `drizzle-orm/bun-sql` (`@ally/db`'s own client never
changes). `postgres` is that devDependency; without it `drizzle-kit migrate` fails with
"please install either of 'pg', 'postgres', ...".

## Layout

```
src/
  client.ts       # builds the Bun SQL client from DATABASE_URL, wraps it in drizzle()
  schema/index.ts # empty schema barrel — tables land here
  index.ts        # public entry: re-exports `db` and `schema`
drizzle.config.ts # drizzle-kit config (dialect, schema path, migrations out dir)
migrations/       # generated, reviewed, committed .sql migrations
```

## Setup

```bash
cp packages/db/.env.example packages/db/.env
# edit DATABASE_URL to point at a real Postgres instance
```

`DATABASE_URL` is read from `process.env` — nothing is defaulted, and both
`src/client.ts` and `drizzle.config.ts` fail fast with a clear error if it's
unset.

## Migration discipline (non-negotiable)

Schema changes are **generate → review → commit → migrate**. This is the one
place Drizzle can go "magic," so it's the one place we add a rule:

1. Edit table definitions under `src/schema/`.
2. `pnpm --filter @ally/db db:generate` — emits a plain, reviewable `.sql`
   file into `migrations/`.
3. **Read the generated SQL by eye.** This is the actual review step — don't
   skip it because the tool produced it. Confirm it does what the schema
   change intended (correct column types, indexes, no accidental drops).
4. Commit the schema change and the generated `.sql` together.
5. `pnpm --filter @ally/db db:migrate` — applies committed migrations.

**`drizzle-kit push` is banned** outside of disposable local scratch DBs. It
diffs the schema straight onto the database with no reviewable SQL artifact —
exactly the "magic path" this repo's modus operandi exists to avoid.

The raw `sql` template tag (from `drizzle-orm`) remains available as an
escape hatch for gnarly analytical or vector queries the query builder can't
express cleanly — it runs on the same underlying `Bun.sql` client, so it's
still reviewable and still gets the connection pool/prepared-statement
behavior for free.

## Deferred

- **Tables.** None exist yet — this task only wires the client and config.
- **pgvector.** The embedding table(s) need a typed `vector(...)` column and
  an HNSW (or IVFFlat) index, but the vector dimensions (driven by the
  Bedrock embedding model) and the distance metric (driven by how retrieval
  queries it) are open questions for the **ai-advisor** — see architecture
  doc §7, open question 2. Do not guess these values when adding the first
  schema.
- **Pooler behavior (`prepare: false`).** Bun's default server-side prepared
  statements break under PgBouncer *transaction*-mode pooling. Revisit once
  the deploy target (RDS Proxy vs PgBouncer vs direct) is decided —
  architecture doc §6 and §7 open question 1.
