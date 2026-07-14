# 02 — Development log (backend): `packages/db` foundation scaffold

**Date:** 2026-07-12
**Agent:** backend-engineer
**Input:** `00-architecture.md` (approved decision: Drizzle on `drizzle-orm/bun-sql`, Prisma rejected, raw `Bun.sql` rejected as the foundation). No `01-tasks.md` existed for this pipeline yet — this log covers the single atomic task requested directly: scaffold `packages/db` with zero tables.

## What was built

A minimal, import-ready `@ally/db` workspace package with **no tables defined**. Every file is new; nothing outside `packages/db/` was touched except the root `pnpm-lock.yaml`, which `pnpm install` updated as an expected side effect of adding the workspace member.

Files created:

- `packages/db/package.json` — name `@ally/db`, private, `type: module`. `dependencies: drizzle-orm@^0.45.2`; `devDependencies: drizzle-kit@^0.31.10`, `@types/bun@^1.3.14`, `typescript@^7.0.2`. Scripts: `typecheck`, `test` (`bun test`), `db:generate` / `db:migrate` (both proxy to `drizzle-kit`; `push` intentionally has no script — see README).
- `packages/db/src/client.ts` — builds the Bun SQL client and the Drizzle instance.
- `packages/db/src/schema/index.ts` — empty schema barrel (`export {}`), documented as the future home of tables, with the pgvector open question flagged inline.
- `packages/db/src/index.ts` — public entry: re-exports `db`, the `Database` type, and `schema` as a namespace.
- `packages/db/drizzle.config.ts` — `drizzle-kit` config: `dialect: "postgresql"`, `schema: "./src/schema"`, `out: "./migrations"`, `dbCredentials.url` from `DATABASE_URL` (same fail-fast guard as `client.ts`).
- `packages/db/migrations/.gitkeep` — empty migrations dir; nothing generated yet (no schema to diff against).
- `packages/db/.env.example` — `DATABASE_URL=postgres://user:password@localhost:5432/ally`.
- `packages/db/tsconfig.json` — self-contained, `strict: true`, `moduleResolution: "Bundler"`, `types: ["bun"]` (the `@types/bun` package installs under `node_modules/@types/bun`, so the compiler-option name is `"bun"`, not `"bun-types"`).
- `packages/db/README.md` — documents the migration discipline (below) and lists deferrals.
- `packages/db/src/index.test.ts` — one smoke test (see TDD note below).

## Key API decisions, confirmed via Context7 before writing code

Fetched from `/drizzle-team/drizzle-orm-docs` (high-reputation, current):

- **Import path:** `import { drizzle } from "drizzle-orm/bun-sql"` — confirmed, this is the real, current path (not guessed).
- **Client construction:** Bun's native Postgres client is `SQL` from the `"bun"` module (i.e. `Bun.sql`'s class): `import { SQL } from "bun"; const client = new SQL(connectionString);`. Bun's docs (bun.com/docs/runtime/sql, cited in `00-architecture.md` §3.1) confirm this client is **lazy** — no network connection opens until the first query — which is why `client.ts` can construct it eagerly at import time without needing a live database, and why the `bun test` smoke test can use an unreachable connection string safely.
- **Wiring client + schema together:** Context7 showed two separate canonical patterns — `drizzle({ client })` (existing client, no schema) and `drizzle({ schema })` (schema for `db.query.*` typing, other driver). `client.ts` composes both into `drizzle({ client, schema })`, which is Drizzle's standard multi-driver config-object shape. This wires `db.query.*` relational-API typing now (currently against an empty schema) so no client changes are needed once tables land — this satisfies the task's explicit ask ("Pass the (currently empty) schema barrel to the client so `db.query` typing is wired").
- **`drizzle-kit` config:** `defineConfig({ dialect: "postgresql", schema, out, dbCredentials: { url } })` — confirmed current shape (not the older `connectionString` key).

## Migration discipline (documented in README, per architecture doc §5–6)

`drizzle-kit generate` → read the generated `.sql` by eye → commit → `drizzle-kit migrate`. **`drizzle-kit push` is banned** (no script exposes it) because it applies a schema diff straight to the database with no reviewable SQL artifact — the one "magic" path the repo's modus operandi exists to avoid. The raw `sql` tag from `drizzle-orm` remains available as an escape hatch for vector/analytical queries; it runs on the same `Bun.sql` client underneath, so pooling/prepared-statement behavior is shared.

## Tests written and how to run them

Only one test exists, deliberately: there is no query behavior yet (no tables), so there is nothing meaningful to assert beyond "the package resolves and exports what it says it exports."

- `packages/db/src/index.test.ts` — sets a syntactically-valid but unreachable `DATABASE_URL` (safe because the Bun SQL client is lazy), dynamically imports `./index`, and asserts `db` is defined, `db.select` is a function (proves it's a real Drizzle instance, not a stub), and `schema` is defined (proves the barrel wires through).
- Run: `cd packages/db && bun test` (or `pnpm --filter @ally/db test` once `pnpm exec` build-script approval is resolved — see Verification notes).

No other tests were written. Adding fake/mock-heavy tests against zero tables would test nothing real and was explicitly avoided per the task's TDD note.

## Verification performed

- `pnpm install` from repo root: succeeds, `pnpm list -r --depth -1` shows `@ally/db@0.0.0` as a recognized workspace member (2 workspace projects total: root + `packages/db` — `apps/*` are still empty `.gitkeep` placeholders, not yet real packages). `pnpm-lock.yaml` gained a `packages/db:` entry.
- Typecheck: `./node_modules/.bin/tsc --noEmit` inside `packages/db` — **zero errors**. (Note: `pnpm exec tsc` currently fails in this environment because pnpm's newer "ignored build scripts" gate — from `esbuild` transitive deps of `drizzle-kit` — intercepts `pnpm exec`/`pnpm install` and asks for `pnpm approve-builds`; this is a pnpm-level interactive gate unrelated to the code and was bypassed by invoking the local binary directly. Flagging this so whoever runs CI knows to run `pnpm approve-builds` once, non-interactively, or add the relevant packages to an allow-list.)
- Fail-fast check (manual, not a `bun test` case): ran `env -u DATABASE_URL bun -e "await import('./src/client.ts')"` — throws the intended `[@ally/db] DATABASE_URL is not set...` error immediately, confirming the guard works before any connection attempt.
- Did **not** attempt to connect to a real database — none is running, per instructions.

## Deferred / follow-ups (do not start without the referenced input)

1. **All tables.** Zero schema exists. This was explicitly in-scope-to-exclude for this task.
2. **pgvector embedding schema** (typed `vector(...)` column, HNSW/IVFFlat index, distance-metric choice) — blocked on **ai-advisor** input: embedding model (drives dimensions) and the distance metric used at query time (drives index `op`). Referenced inline in `src/schema/index.ts` and in the README's "Deferred" section, pointing back to `00-architecture.md` §7 open question 2.
3. **Pooler behavior (`prepare: false` for PgBouncer transaction-mode)** — deferred until the deploy target (RDS Proxy vs PgBouncer vs direct) is decided; architecture doc §6/§7 open question 1. `client.ts` currently passes no extra connection options, which is correct for the "no infra yet" state but will need revisiting.
4. **`pnpm approve-builds`** — the workspace has never had its build-script allow-list configured; first real `pnpm install`/`pnpm exec` run in CI or by another agent will hit the same interactive gate noted above. Not fixed here since it's a repo-wide pnpm config concern, not specific to `packages/db`, and touching it risked exceeding this task's scope.
5. No `01-tasks.md` exists for this pipeline. If more `packages/db` work follows (first migration, first table), consider asking the architect to emit one so future task IDs are traceable in this log.

## Contract for consumers (frontend agent / future LLMs)

- Import surface: `import { db, schema } from "@ally/db"` (also `import type { Database } from "@ally/db"`).
- `db` is a live Drizzle instance over `Bun.sql`; it throws at import time if `process.env.DATABASE_URL` is unset — any consumer (e.g. `apps/api`) must have that env var set before importing this package, even indirectly.
- `schema` is currently an empty namespace object — safe to import, nothing to query yet.
- Nothing in `apps/api` was touched; that app doesn't exist yet beyond a `.gitkeep`.
