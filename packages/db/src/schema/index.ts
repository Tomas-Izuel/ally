/**
 * Schema barrel — single source of truth for Drizzle table definitions.
 *
 * `auth.ts` (user/session/account/verification) is authored by
 * `better-auth generate` (see docs/pipelines/2026-07-13-auth-api/01-tasks.md
 * T4) — do not hand-edit those table definitions; regenerate instead.
 *
 * `connector.ts` (T2, docs/pipelines/2026-07-14-notion-connector/) is the first
 * domain schema — hand-written, unlike auth.ts.
 *
 * The pgvector embedding tables still don't exist here. The first vector
 * schema is gated on the ai-advisor confirming the embedding model (drives
 * vector dimensions) and the distance metric used at query time (drives the
 * index `op`). See
 * docs/pipelines/2026-07-12-db-access-orm-vs-bun-sql/00-architecture.md §7
 * (open question 2) for the pending decision.
 *
 * Add `export * from './<table>'` per table module as they're created.
 */
export * from "./auth";
export * from "./connector";
