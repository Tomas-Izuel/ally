/**
 * Idempotent domain seed — run with `bun run db:seed` (see packages/db/README.md).
 *
 * Currently seeds the single `connector` catalog row this slice needs: `kind='notion'`
 * (docs/pipelines/2026-07-14-notion-connector/01-tasks.md T2). `onConflictDoNothing` relies on
 * the `connector.kind` unique constraint (src/schema/connector.ts) — running this script
 * repeatedly never creates a duplicate row.
 *
 * Not a migration: seeds are data, not schema, so they stay out of `migrations/` and the
 * generate/review/migrate pipeline. This script is meant to be re-run freely (local dev, CI
 * fixtures) — it never drops or updates existing rows.
 */
import { db } from "./client";
import { connector } from "./schema/connector";

async function seed() {
  const inserted = await db
    .insert(connector)
    .values({ kind: "notion", name: "Notion" })
    .onConflictDoNothing({ target: connector.kind })
    .returning({ id: connector.id });

  if (inserted.length > 0) {
    console.log(`[@ally/db] seeded connector kind=notion (id=${inserted[0]?.id})`);
  } else {
    console.log("[@ally/db] connector kind=notion already present, skipped");
  }
}

await seed();
