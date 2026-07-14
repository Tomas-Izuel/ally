# 00 — Data layer for `packages/db`: Bun native SQL vs ORM/query-builder

**Date:** 2026-07-12
**Stage:** Architecture decision (no code)
**Scope:** How `apps/api` (Bun + Hono) talks to Postgres + pgvector, materialized as the shared `packages/db`.
**Status:** Proposal — awaiting approval.

---

## 0. Live-infra mapping (Step 0) — deliberately skipped

This is greenfield. Nothing is deployed, so **the mandatory AWS MCP live-infra mapping does not apply and was intentionally not run.** There is no ECS/RDS/VPC/Bedrock topology to inspect yet.

**Intended target (per `CLAUDE.md`):** AWS, containerized Docker on **arm64**, Postgres + pgvector as the primary store, Redis alongside, AI via AWS Bedrock. Exact deploy target is still *"to define."* The only infra facts that bind this decision:

- The data layer ships **inside a Bun Docker image (arm64)** — so dependency weight, native-module/cross-arch compatibility, and cold-start matter.
- Postgres will be **managed (almost certainly RDS/Aurora)** and may sit **behind a pooler** (RDS Proxy or PgBouncer) — this constrains prepared-statement behaviour (see §6).
- pgvector is **central to the product** (RAG/embeddings), not a side feature. This is the single heaviest factor in the decision.

If/when infra lands, revisit the pooler assumption in §6 and the connection-pool sizing.

---

## 1. Problem & context

`packages/db` is the one module every backend feature will route through. We must pick its foundation **now**, while the cost of choosing is at its structural minimum: no schema, no queries, no migrations, no launch. We are optimizing a **starting point**, not planning a migration.

The candidates:

- **Bun native SQL (`Bun.sql`)** — the runtime's built-in Postgres client.
- **Drizzle** — TypeScript-first, "headless" ORM / typed query layer.
- **Kysely** — pure type-safe SQL query builder.
- **Prisma** — full ORM with its own schema DSL and generated client (included for completeness).

Scoring axes (from the brief): **efficiency**, **comfort/DX**, **pgvector**, **control (modus-operandi fit)**, **migrations & schema ownership**.

The decisive lens is `CLAUDE.md`'s reason-for-existence: **do not lose control of the codebase.** The prior version died from vibe-coding. `apps/api` is the *highest-control* surface. So a data layer wins here not by being the most powerful, but by being the most **legible, debuggable, explicit, and reversible** while still being safe.

---

## 2. Pushback on the framing

Two corrections before the trade-offs, because the question contains a hidden assumption:

1. **"ORM vs Bun.sql" is a false binary.** Drizzle's Postgres driver *is* `drizzle-orm/bun-sql` — **Drizzle runs on top of `Bun.sql`.** So this is not "raw Bun driver vs a competing driver." Both winning options use the same underlying Bun client. The real question is narrower and less scary: **how much typed structure do we lay over the same driver?** That reframing defuses the "heavy ORM vs raw SQL I can see" fear — the modern TS options are *thin* and keep SQL visible.

2. **"Raw SQL = more control" is only half true.** Hand-written `Bun.sql` gives you total control over the *SQL string*, but **zero compile-time control over correctness**: a renamed column, a wrong type, a dropped `WHERE` — all become runtime errors, discovered in production or not at all. For a schema that will churn hard during a RAG build-out, that is a *loss* of control in the sense `CLAUDE.md` actually cares about (a human being able to trust the diff). "Legible" and "safe" are different guarantees; the modus operandi wants **both**, and raw SQL only delivers the first. This is the core reason I do not recommend raw `Bun.sql` as the foundation despite its appeal.

Neither correction means "use the heaviest tool." It means the sweet spot is a **thin typed layer over `Bun.sql`**, not either extreme.

---

## 3. Research findings

### 3.1 Bun native SQL (`Bun.sql`) — source: bun.com/docs/runtime/sql (fetched 2026-07-12)

- **Postgres is first-class** (also MySQL/SQLite). Tagged-template queries with **automatic parameterization** → SQL-injection-safe by construction.
- **Automatic connection pooling** (`max`, `idleTimeout`, `maxLifetime`, `connectionTimeout`); lazy — no connection until first query.
- **Named prepared statements cached server-side by default**; disable with `prepare: false` (needed behind PgBouncer *transaction* mode). Binary protocol; JSC-accelerated object creation → genuinely fast.
- **Transactions** via `sql.begin()`, savepoints, and 2PC (`beginDistributed`).
- **Query helpers**: `sql(obj)` for inserts/updates, `sql([...])` for `WHERE IN`, `sql.array()` for PG arrays, `sql("table")` for dynamic identifiers.
- **Critical gaps for us:**
  - **No pgvector / custom-type support.** Not mentioned; vector columns come back as strings and must be hand-serialized to/from the `'[...]'::vector` literal. Distance operators (`<->`, `<=>`, `<#>`) are hand-written strings.
  - **No TypeScript result typing** — rows are effectively untyped; you cast or validate manually.
  - **No migrations.** You build your own runner.
  - `LISTEN`/`NOTIFY`/`COPY` not implemented; multidimensional/NULL-element arrays and column name/type transforms are **roadmap items** — i.e. the custom-type story is still maturing.
- **Zero dependencies / zero install weight** — it's in the runtime. Best-in-class for Docker image size and cold start.

**Read:** an excellent, fast, safe *driver*. Not, on its own, a *data layer* — it deliberately omits typing, custom types, and migrations, which is exactly the surface a RAG product leans on.

### 3.2 Drizzle — source: Context7 `/websites/orm_drizzle_team` (2026-07-12)

- **First-class pgvector.** A real `vector('embedding', { dimensions: 1536 })` column type; `index('...').using('hnsw', table.embedding.op('vector_cosine_ops'))` for HNSW/IVFFlat; and typed distance helpers **`cosineDistance` / `l2Distance` / `innerProduct` / `l1Distance` / hamming / jaccard** that compose directly into `orderBy`/`select`. This is the single strongest fit for our product's hot path.
- **Runs on `Bun.sql`:** `import { drizzle } from 'drizzle-orm/bun-sql'` — same driver, same pooling, plus typing.
- **Schema-as-code in TypeScript** is the single source of truth; `$inferSelect`/`$inferInsert` give row types for free; **`drizzle-zod`** derives Zod schemas from tables — directly relevant to `packages/schemas`.
- **`drizzle-kit`** migrations: `generate` emits **plain reviewable `.sql`** files from schema diffs, `migrate` applies them. (`push` exists for throwaway dev only — we would ban it in favour of generate-review-commit-migrate; see §6.)
- **Headless / near-zero-dependency**, tree-shakeable; escape hatch is the `sql` tag for anything the builder can't express — same ergonomics as raw Bun, when you want it.

### 3.3 Kysely — source: Context7 `/websites/kysely_dev` (2026-07-12)

- **Pure type-safe query builder**, ~1:1 with SQL — arguably the *most legible* builder; emits exactly the SQL you'd expect, zero relational "magic."
- Runs on Bun (`bun install kysely`); today wires through the **`pg` `Pool`** via `PostgresDialect` (a community Bun-SQL dialect exists but is less standard than Drizzle's first-party one).
- **`sql` template escape hatch** with generic typing — this is how pgvector is done: **there is no first-class vector type or distance helper**; every vector op is a hand-written `sql` fragment.
- **Migrations** via its own `Migrator` + `kysely-ctl`; you **write raw SQL/DDL by hand** — maximum ownership.
- **No schema-as-code.** Types are a hand-maintained `Database` interface *or* generated by `kysely-codegen` from a live DB — i.e. types and migrations are **two artifacts to keep in sync** (or a codegen step in the build).

### 3.4 Prisma — general/current knowledge (not deep-fetched; ruled out early)

- Separate `.prisma` schema DSL, generated client, historically a Rust query engine (now a TS driver option). Heaviest install/image footprint of the four.
- **Hides SQL by design**, opaque generated client, pgvector only via preview features / `$queryRaw`. This is the archetype of "the ORM nobody can fully see through" — a direct contradiction of the modus operandi. **Rejected**; kept in the table for contrast only.

---

## 4. Options & trade-offs

| Axis | **Bun native SQL** | **Drizzle** (on bun-sql) | **Kysely** | Prisma |
|---|---|---|---|---|
| **Efficiency (runtime)** | Best — driver-level, JSC-accelerated, binary protocol | Best-tier — thin layer over the *same* driver; negligible overhead | Very good — thin builder, but goes via `pg` Pool today | Heaviest; extra engine/serialization |
| **Image weight / cold start (arm64)** | Best — zero deps, in-runtime | Small — headless, tree-shakeable | Small — but adds `pg` native dep | Largest — client + engine |
| **Type safety** | None (manual casts) | Strong — schema-inferred types | Strong — builder-inferred, but from a *separate* type source | Strong — generated |
| **Comfort/DX** | Low for CRUD churn (hand SQL + hand mapping) | High — typed CRUD, autocomplete, `sql` escape hatch when needed | High for query authoring; lower for schema/type upkeep | High until you need raw SQL |
| **Zod / `packages/schemas` fit** | Manual validators, easy drift | **`drizzle-zod` derives schemas from tables** — one source | Codegen types, Zod written separately | Separate generators |
| **pgvector** | Escape-hatch only; hand-serialize vectors + operators | **First-class**: `vector` column, HNSW index, distance helpers | Escape-hatch only (`sql` fragments) | Preview / `$queryRaw` |
| **Control / legibility** | SQL fully visible; **but correctness invisible** | SQL-like + `.toSQL()`/logger shows emitted SQL; generated migrations are reviewable `.sql` | **Most legible builder**; you own every migration by hand | Poor — generated client hides SQL |
| **Migrations & schema ownership** | Build your own runner | `drizzle-kit generate` → review `.sql` → `migrate` | Hand-written raw SQL migrations (max ownership) | Prisma Migrate (opaque-ish) |
| **Lock-in / reversibility** | None (raw SQL is portable) | Low — schema is plain TS, migrations are plain SQL; and it's the same driver underneath | Low — output is plain SQL | High — DSL + client |
| **Maturity risk** | Bun SQL custom-type story still maturing (roadmap: type transforms) | Mature, widely run on Bun + pgvector | Mature, very stable | Mature but heavy |

---

## 5. Recommended architecture

### Recommendation: **Drizzle**, used with a deliberately conservative discipline, as the foundation of `packages/db`. Runner-up: **Kysely**. Do **not** build the foundation on raw `Bun.sql`, and do **not** use Prisma.

**Why Drizzle wins on *this* project's terms — not in the abstract:**

1. **pgvector is the product, and Drizzle is the only candidate that treats it as first-class.** A typed `vector` column, HNSW index declaration, and composable `cosineDistance`/`l2Distance` helpers mean the RAG hot path is written in checked, readable code instead of stringly-typed `sql` fragments hand-serializing `'[...]'::vector` everywhere. With Bun raw or Kysely, every vector query is an escape hatch — precisely the "easy to get subtly wrong, hard to review by eye" situation the modus operandi exists to prevent.

2. **It satisfies the *real* definition of control.** `CLAUDE.md` wants diffs a human can trust. Drizzle gives **both** guarantees raw SQL cannot give together: the SQL stays visible (SQL-like builder, `.toSQL()`, query logger, and *reviewable generated `.sql` migrations*), **and** a renamed column or wrong type fails at compile time instead of in production. Legible *and* safe.

3. **It's not the "heavy ORM" the framing feared.** It's headless, near-zero-dependency, tree-shakeable, and **runs on `Bun.sql`** — so we keep Bun's pooling, prepared statements, binary protocol, and tiny image, and simply add typing + pgvector + migrations on top. We are not giving up the Bun driver; we are giving it a typed skin.

4. **One schema source of truth that feeds `packages/schemas`.** `drizzle-zod` derives Zod contracts from the same table definitions the DB uses, shrinking the drift surface between DB ↔ API ↔ web. Kysely's split (codegen types + separately hand-written Zod + separately hand-written migrations = three artifacts to keep in sync) is more moving parts, i.e. more ways to quietly lose control.

**The discipline that makes it modus-operandi-compliant** (this is a contract on *how* we use Drizzle, and belongs in `packages/db`'s README):

- **Migrations are `generate` → read the `.sql` → commit → `migrate`.** `drizzle-kit push` (schema-diff auto-apply) is **banned** outside disposable local scratch — it is the one "magic" path and it hides the diff.
- **Prefer the SQL-like core** (`select().from().where()`); use the higher-level *relational query API* sparingly and only where it reads clearly. Keep a query logger on in dev so emitted SQL is always visible.
- **Raw `sql` escape hatch is allowed and expected** for gnarly analytical/vector queries — this is where the "Bun.sql feel" lives, on the same driver, and it stays reviewable.

### Where it lands in the monorepo (prose only — no schema exists yet)

```
packages/db/
  schema/            # Drizzle table definitions = single source of truth (incl. vector columns, HNSW indexes)
  migrations/        # drizzle-kit generate output: plain reviewable .sql, committed
  client.ts          # drizzle(Bun.sql client) — pool config, prepared-stmt toggle (see §6)
  index.ts           # exports: db client + typed table refs + query helpers
  drizzle.config.ts  # points kit at schema/ and migrations/
packages/schemas/    # Zod contracts; DB-shaped ones derived via drizzle-zod, then extended for API/web
apps/api/            # imports { db } from @ally/db; Hono handlers own business logic, not raw driver access
```

Data flow: **Hono handler → `packages/db` typed query (Drizzle, on `Bun.sql` pool) → Postgres/pgvector**. Redis and Bedmodel/Bedrock calls sit outside `packages/db`. `packages/db` owns *only* Postgres access and migrations.

### The hybrid, stated explicitly

The recommendation **is** the hybrid the brief asked about: **Drizzle as the thin typed layer, `Bun.sql` as the driver beneath it, and the raw `sql` tag as the escape hatch** for the few queries where hand-written SQL is clearer. We get Bun's efficiency and legibility *and* type safety, migrations, and first-class pgvector — without maintaining two data layers.

### When the runner-up (Kysely) would flip the decision

Pick **Kysely** instead if, in discussion, we decide that **owning every migration as hand-written raw SQL and having zero schema-DSL** outranks pgvector ergonomics and the single-source Zod bridge. Kysely is the most legible builder and the purest "control" story, at the cost of: pgvector-by-escape-hatch everywhere, and types+migrations+Zod as three separately-maintained artifacts. Given pgvector is central, I weight this below Drizzle — but it's a legitimate, defensible second choice, not a straw man.

---

## 6. Cross-cutting concerns

- **Pooler / prepared statements.** Bun's default server-side prepared statements break under PgBouncer *transaction* pooling. If we land on RDS Proxy or PgBouncer, set `prepare: false` (or use session pooling). Decide alongside the deploy target. Drizzle passes this straight through to `Bun.sql`.
- **Connection pooling.** Sized on the Bun client (`max`, `idleTimeout`, `maxLifetime`) regardless of option — Drizzle does not add its own pool.
- **pgvector provisioning.** The `vector` extension + index type (HNSW vs IVFFlat) and its build parameters are a **migration concern** and a **retrieval-quality/AI concern** — flag for the **ai-advisor** before the embedding schema is finalized (dimensions must match the chosen Bedrock embedding model; index/distance metric must match the similarity used at query time).
- **Observability.** Keep Drizzle's query logger on in dev; in prod, log slow queries. `.toSQL()` available for any query under review.
- **Failure modes / rollback.** Every migration is a committed `.sql` — reversible by writing the down migration; nothing auto-applies in CI/prod. Rolling back the *library* choice is cheap for ~as long as the schema is small; this decision is made now precisely to keep that window from mattering.
- **Cost.** No infra to price yet. The only cost signal here is image size / cold start (all three lean options are cheap; Prisma is the outlier). Revisit under Step 0 once infra exists.
- **Scaling limits.** None introduced by Drizzle beyond Postgres/pgvector's own (HNSW build cost, recall/latency tuning) — again an ai-advisor topic.

---

## 7. Open questions & assumptions

1. **Deploy target / pooler** (RDS Proxy vs PgBouncer vs direct) is unresolved — it sets the `prepare` flag. Assumed: managed Postgres, possibly pooled.
2. **Embedding model + dimensions** (which Bedrock model) drives the `vector` column size and index choice — **ai-advisor** input needed before schema T-work.
3. **`drizzle-kit push` ban** — confirm the team accepts generate-review-migrate as the only migration path (my recommendation).
4. **Relational-query-API latitude** — confirm we keep to the SQL-like core by default and treat the relational API as opt-in per query.
5. **Does the team want to keep the door open to Kysely?** If "own every migration by hand, no schema DSL" is a hard value, we should discuss before locking Drizzle in — this is the one place the recommendation is genuinely contestable.

---

**Status: ready for approval.** No code written. On approval, the follow-up would be a small `01-tasks.md` to scaffold `packages/db` (client + config + first migration harness) as atomic backend tasks, with the pgvector schema task gated on ai-advisor input.
