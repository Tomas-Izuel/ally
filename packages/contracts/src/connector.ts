import * as z from "zod";

/**
 * Connector kinds supported by the ingest pipeline (see
 * docs/pipelines/2026-07-14-notion-connector/00-architecture.md §5.6). Single source of truth —
 * mirrored 1:1 by the SQL enum `connector_kind` introduced in T2. Only `notion` ships in this
 * slice; `gdrive` is reserved for Release 2.0 so the enum doesn't need to widen later.
 */
export const ConnectorKind = z.enum(["notion", "gdrive"]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

/**
 * Node type of a discovered top-level object (arch §5.3/§5.6). Mirrored 1:1 by the SQL enum
 * `node_type` introduced in T2. `page`/`database` are populated by the Notion connector in this
 * slice; `folder`/`file` are reserved for the Google Drive connector (Release 2.0).
 *
 * Deliberately excludes `NodeRole` — retired by amendment E3 (arch §2/§6): there is no
 * role-tagged hierarchy tree in the adopted design, only flat top-level `subject` candidates.
 */
export const NodeType = z.enum(["page", "database", "folder", "file"]);
export type NodeType = z.infer<typeof NodeType>;

/**
 * A candidate `subject` discovered by `listTopLevel` + `discoverSubjects` (arch §5.4), before the
 * student imports it. `title` is nullable because Notion pages/database rows can lack a
 * resolvable title (e.g. an empty title property). `possiblyNested` is the heuristic warning flag
 * (arch §2.5/§5.4) set when a single top-level object has many child pages — it never blocks
 * discovery, only surfaces a hint to the UI.
 */
export const SubjectCandidate = z.object({
  id: z.string(),
  externalId: z.string(),
  title: z.string().nullable(),
  nodeType: NodeType,
  possiblyNested: z.boolean().optional(),
});
export type SubjectCandidate = z.infer<typeof SubjectCandidate>;

/**
 * Exact shape returned by `GET /api/connectors/:userConnectorId/subjects/candidates` (T9).
 * Follows the auth.ts convention of naming the endpoint's response type after the resource it
 * wraps rather than exporting a bare array, so future fields (e.g. pagination) are additive.
 */
export const SubjectCandidatesResponse = z.object({
  candidates: z.array(SubjectCandidate),
});
export type SubjectCandidatesResponse = z.infer<typeof SubjectCandidatesResponse>;

/**
 * Exact shape returned by `POST /api/connectors/:userConnectorId/sync` (T8). Counters are the
 * outcome of one synchronous discovery run: `topLevelSeen` is what `listTopLevel` returned before
 * `discoverSubjects` ran, `subjectsUpserted`/`subjectsDeleted` describe the resulting write to
 * `subject` (upsert vs. soft-delete of vanished candidates, per P10). `warnings` carries
 * non-blocking heuristics such as the possibly-nested notice (arch §2.5) — plain strings, no
 * structured code, since this slice has exactly one warning kind.
 */
export const SyncResult = z.object({
  topLevelSeen: z.number(),
  subjectsUpserted: z.number(),
  subjectsDeleted: z.number(),
  warnings: z.array(z.string()),
});
export type SyncResult = z.infer<typeof SyncResult>;

/**
 * Exact shape of one entry in the array returned by `GET /api/connectors` (T9) — the user's
 * connectors, active and disconnected. `workspaceName`/`lastSyncedAt` are nullable because a
 * connector can exist before its first successful sync; `disconnectedAt` is nullable/settable to
 * distinguish active from soft-disconnected connectors (arch §5.1, `DELETE` is a soft-disconnect,
 * never a physical delete).
 */
export const ConnectorSummary = z.object({
  id: z.string(),
  kind: ConnectorKind,
  workspaceName: z.string().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  disconnectedAt: z.iso.datetime().nullable(),
});
export type ConnectorSummary = z.infer<typeof ConnectorSummary>;
