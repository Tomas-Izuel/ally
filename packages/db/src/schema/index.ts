/**
 * Schema barrel — single source of truth for Drizzle table definitions.
 *
 * Intentionally empty. This is the atomic-foundation step for `packages/db`:
 * wire the Drizzle client on `Bun.sql` with a (currently empty) schema so
 * `db.query.*` typing is ready the moment tables land.
 *
 * No tables are defined here yet. In particular, the first real schema work
 * will be the pgvector embedding tables (a typed `vector(...)` column + an
 * HNSW index via `.using('hnsw', table.embedding.op('vector_cosine_ops'))`),
 * which is gated on the ai-advisor confirming:
 *   - the embedding model (drives vector dimensions), and
 *   - the distance metric used at query time (drives the index `op`).
 * See docs/pipelines/2026-07-12-db-access-orm-vs-bun-sql/00-architecture.md
 * §7 (open question 2) for the pending decision.
 *
 * Add `export * from './<table>'` per table module as they're created.
 */
export {};
