import type { NodeType } from "@ally/contracts";
import type { DiscoveredSubject } from "@ally/connector-core";

/** Subject rows.name is NOT NULL (T4), but Notion pages/data-source rows can lack a resolvable
 * title (empty title property) and DiscoveredSubject.title is nullable on the wire (T5/T1). This
 * is the fallback promised as a T4 follow-up. */
const UNTITLED_FALLBACK = "Untitled";

/**
 * The slice of an existing `subject` row this function needs — deliberately not the full Drizzle
 * row type, so this module (and its tests) have zero dependency on `@ally/db`.
 */
export interface ExistingSubject {
  id: string;
  externalId: string;
  deletedAt: Date | null;
}

export interface SubjectUpsertPlanEntry {
  externalId: string;
  externalParentId: string | null;
  nodeType: NodeType;
  name: string;
}

export interface SyncPlan {
  upserts: SubjectUpsertPlanEntry[];
  deleteIds: string[];
  warnings: string[];
}

/**
 * Determines what should happen to `subject` rows for one sync run — pure, no network/DB I/O, so
 * it can be reused verbatim by a future async worker (arch §5.7/§5.4, T8 task doc: "función pura...
 * reutilizable por un worker en el futuro slice de jobs").
 *
 * - **Upserts**: one plan entry per currently-discovered candidate, always — whether it's brand
 *   new, already active, or reviving a soft-deleted row is a DB-layer concern (an `ON CONFLICT
 *   (user_connector_id, external_id) DO UPDATE ... SET deleted_at = NULL`), not something this
 *   function needs to pre-compute. This keeps the function's job to exactly one thing: "map
 *   discovered candidates to what a subject row should look like."
 * - **Soft-deletes** (P10): any *currently active* (`deletedAt === null`) existing subject whose
 *   `externalId` didn't show up in this discovery run. An already soft-deleted row that still
 *   doesn't appear is left alone — it's not "deleted again," there's nothing to change.
 * - **Warnings**: surfaces `possiblyNested` candidates (computed upstream by `listTopLevel`, which
 *   is the only place with visibility into the full unfiltered Notion result set — a
 *   `DiscoveredSubject` here is already filtered down to top-level candidates only, so this
 *   function itself couldn't compute that heuristic even if it tried). Never blocks the plan.
 */
export function discoverSubjects(params: {
  discovered: DiscoveredSubject[];
  existing: ExistingSubject[];
}): SyncPlan {
  const discoveredExternalIds = new Set(params.discovered.map((subject) => subject.externalId));

  const upserts: SubjectUpsertPlanEntry[] = params.discovered.map((subject) => ({
    externalId: subject.externalId,
    externalParentId: subject.externalParentId,
    nodeType: subject.nodeType,
    name: subject.title && subject.title.length > 0 ? subject.title : UNTITLED_FALLBACK,
  }));

  const deleteIds = params.existing
    .filter((row) => row.deletedAt === null && !discoveredExternalIds.has(row.externalId))
    .map((row) => row.id);

  const warnings = params.discovered
    .filter((subject) => subject.possiblyNested === true)
    .map(
      (subject) =>
        `"${subject.title ?? UNTITLED_FALLBACK}" (${subject.externalId}) has many child pages — ` +
        "you may have wanted to share each subject separately.",
    );

  return { upserts, deleteIds, warnings };
}
