import type { ConnectorKind, NodeType } from "@ally/contracts";

/**
 * The minimal seam a `Connector` needs to operate against a workspace/account, and what a
 * `SecretStore` encrypts/decrypts at rest (T6, `connector_secret`). Deliberately provider-agnostic
 * — Notion is the only implementation in this slice (T7), but Google Drive (Release 2.0) must fit
 * the same shape without widening it. `workspaceId`/`workspaceName` are optional because not every
 * connector kind is workspace-scoped the way Notion is; `raw` is the provider-specific escape
 * hatch (Notion's `bot_id`, `owner`, `duplicated_template_id`, …) so this type never needs a field
 * added per-provider.
 *
 * Mirrors what T7's OAuth callback parses from `POST https://api.notion.com/v1/oauth/token`
 * (arch §5.1/§7 of docs/pipelines/2026-07-14-notion-connector/00-architecture.md) and what
 * `SecretStore.put`/`get` round-trip end to end — never logged, never returned to the client.
 */
export interface ConnectorCredentials {
  accessToken: string;
  refreshToken?: string;
  workspaceId?: string;
  workspaceName?: string;
  raw?: Record<string, unknown>;
}

/**
 * A top-level object discovered by `Connector.listTopLevel`, **before** it has been persisted as a
 * `subject` row (T4/T8). Deliberately a distinct type from `SubjectCandidate` (`@ally/contracts`,
 * T1) rather than a reuse — `SubjectCandidate` carries `id`, the database-assigned primary key of
 * an already-upserted `subject` row, and `listTopLevel` runs strictly before any database write.
 * Reusing `SubjectCandidate` here would force either a fake `id` (a lie) or making `id` optional on
 * the wire contract (weakening the type for every consumer, including `apps/web`, to accommodate a
 * backend-internal pre-persistence state it never sees).
 *
 * The dependency direction stays one-way and matches how the pipeline actually flows: T8's
 * `discoverSubjects` takes `DiscoveredSubject[]` in, upserts `subject` rows, and only then produces
 * `SubjectCandidate`s (with `id`) for `SubjectCandidatesResponse`. `DiscoveredSubject` lives here
 * (not in `@ally/contracts`) because it never crosses the HTTP boundary — it's vocabulary internal
 * to the connector abstraction, not a wire contract `apps/web` or any other consumer ever sees.
 *
 * Named `DiscoveredSubject` rather than reusing the architecture doc's pseudocode name
 * (`SubjectCandidate`, arch §5.3) specifically to avoid two same-named, differently-shaped types
 * existing in the same codebase — `SubjectCandidate` already means "the wire/DB shape" per T1.
 */
export interface DiscoveredSubject {
  externalId: string;
  externalParentId: string | null;
  nodeType: NodeType;
  title: string | null;
  possiblyNested?: boolean;
  raw?: Record<string, unknown>;
}

/**
 * The connector abstraction (T5, arch §5.3). Exactly one real implementation exists in this slice
 * (Notion, T7/T8) — this interface names the seam for Google Drive (Release 2.0) without
 * speculative methods "just in case".
 *
 * `listTopLevel` returns an `AsyncIterable`, not a `Promise<DiscoveredSubject[]>`: Notion's
 * `POST /v1/search` is cursor-paginated and rate-limited (~3 rps, 429 + `Retry-After`, per T8's
 * acceptance criteria) — an `AsyncIterable` lets the concrete implementation yield one page at a
 * time (throttling between pages) and lets T8's `discoverSubjects` consume/upsert incrementally,
 * instead of forcing every implementation to buffer an entire workspace's top-level objects in
 * memory before returning. This mirrors the signature already fixed in arch §5.3
 * (`listTopLevel(creds): AsyncIterable<SubjectCandidate>`) — kept here under the renamed type
 * (`DiscoveredSubject`, see above) rather than changed to a plain array.
 */
export interface Connector {
  readonly kind: ConnectorKind;

  /** Builds the provider's OAuth authorization URL (T7's `GET /connectors/notion/connect`). */
  buildAuthorizationUrl(input: { state: string; redirectUri: string }): string;

  /** Exchanges an OAuth `code` for credentials (T7's `GET /connectors/notion/callback`). */
  exchangeCode(input: { code: string; redirectUri: string }): Promise<ConnectorCredentials>;

  /**
   * Refreshes credentials ahead of/after a 401, if the provider issued a `refreshToken`. Optional:
   * not every provider's grant is refreshable (arch §3.1 — Notion's `refresh_token` is nullable
   * and config-dependent), and T7 explicitly allows stubbing this out initially.
   */
  refresh?(credentials: ConnectorCredentials): Promise<ConnectorCredentials>;

  /**
   * Best-effort remote token revocation (T9, `DELETE /api/connectors/:userConnectorId`). Optional
   * — not every provider exposes one; Notion does (`POST /v1/oauth/revoke`, Context7-verified), so
   * this is a real capability for the one implementation in this slice, not a speculative method.
   * Throws on failure like any other method here — the CALLER is responsible for treating it as
   * best-effort (catching and logging, never letting a revoke failure block a local
   * soft-disconnect that must always succeed once ownership is confirmed). See the T9 dev log for
   * the full reasoning.
   */
  revoke?(credentials: ConnectorCredentials): Promise<void>;

  /** Discovers top-level objects only — does NOT walk into page/block content (arch §3.2/§5.4). */
  listTopLevel(credentials: ConnectorCredentials): AsyncIterable<DiscoveredSubject>;
}

/**
 * Envelope-encryption seam for `ConnectorCredentials` at rest (T5/T6, arch §5.2). Exactly one
 * implementation in this slice — AES-256-GCM backed by `connector_secret` (T6, dev-only,
 * `src/secret-store.ts`). The production KMS envelope is a documented seam (T6 README), not a
 * second implementation here.
 *
 * `credentials_ref` (the opaque pointer stored on `user_connector.credentials_ref`, never the raw
 * token) has the shape `secret://connector/{id}`, where `{id}` is the `connector_secret` row's own
 * primary key — `get`/`delete` operate on that pointer alone.
 *
 * `put`'s optional `ref` resolves the T4 dev log's open question about `connector_secret`'s
 * `UNIQUE(user_connector_id)` constraint: passing an **existing** ref re-encrypts and updates that
 * same row in place (the token-refresh path — `Connector.refresh` returns new credentials for the
 * SAME connection, it never creates a new one) instead of inserting a second row and orphaning the
 * old one. Omitting `ref` creates a new secret and returns its freshly minted ref.
 *
 * **T6 amendment to the T5 signature:** `put` also takes `userConnectorId` (first parameter,
 * required). Reason: `connector_secret.user_connector_id` is a `NOT NULL` FK (T4) — a brand-new
 * secret row cannot be created without knowing which connection it belongs to, so `put` must carry
 * that context on the create path. It's required on the update path too (not just create) so a
 * single, consistent signature covers both, and so an implementation can defensively verify the
 * `ref` it was handed actually belongs to the claimed connection before mutating it (cheap
 * cross-tenant sanity check, not just an assumed invariant). This is a minimal, justified deviation
 * from arch §5.3's pseudocode (`put(ref, creds)`, which — like T5's original `put(creds, ref?)` —
 * never accounted for the FK) and from T5's own original two-argument shape; both `get`/`delete`
 * are unchanged.
 */
export interface SecretStore {
  put(userConnectorId: string, credentials: ConnectorCredentials, ref?: string): Promise<string>;
  get(ref: string): Promise<ConnectorCredentials>;
  delete(ref: string): Promise<void>;
}
