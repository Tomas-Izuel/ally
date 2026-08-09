import { Hono } from "hono";

import { ConnectorSummary, SubjectCandidate, SubjectCandidatesResponse, SyncResult } from "@ally/contracts";

import { requireAuth, type AuthVariables } from "../middleware/require-auth";
import {
  disconnectConnector,
  listConnections,
  listSubjectCandidates,
  syncConnectorSubjects,
} from "./connectors.service";
import { connectorDeps } from "./deps";

/**
 * Connector-agnostic endpoints (T9, arch §5.1) — mounted at `/api/connectors` by `app.ts`. Cut
 * point of the Notion connector slice: sync (discovery), candidates (read), connection summary
 * (read), disconnect (soft, best-effort remote revoke). Selecting/materializing candidates into
 * imported content is the next slice, out of scope here.
 *
 * **T9 sync-move refactor (fixes a T8 deviation from arch §5.1):** `POST /:userConnectorId/sync`
 * used to live on `connectors/notion/routes.ts`, mounted under `/api/connectors/notion`, making its
 * real path `/api/connectors/notion/:userConnectorId/sync` — but sync isn't Notion-specific (it's
 * an operation on any `user_connector`, dispatched by `kind` via `./registry.ts`'s
 * `resolveConnector`), and both the arch doc's endpoint table and `@ally/contracts`'s own
 * `SyncResult` doc comment always specified the generic path used here. Moved, with its ownership
 * check switched from an inline query (T8) to this file's shared `findOwnedUserConnector` (same
 * helper candidates/disconnect already used) — one tenancy/404 implementation for every
 * per-connection operation now, not two. See the T9 dev log for the full account of the original
 * discrepancy and this fix. Disconnect's revoke also now dispatches through `resolveConnector`
 * instead of constructing its own separate Notion connector instance (that redundant construction
 * — a second `parseEnv`/`createNotionConnector` call living in this very file — is exactly what
 * `./notion/index.ts` + `./registry.ts` were introduced to remove).
 *
 * **ADR 04 §6/R5 (consolidated):** every handler below is thin — all four (sync, disconnect, and the
 * two reads) call into the single connector-agnostic `./connectors.service.ts` and only map the
 * returned domain object/rows to the wire contract (`.parse` + `c.json`). This router does **not**
 * import `@ally/db`, `schema`, `drizzle-orm`, or `findOwnedUserConnector` — persistence and tenancy
 * are entirely the service's concern. Ownership/tenancy failures are thrown as `NotFound` inside the
 * service and bubble to the single `app.onError` (404); the route never branches on error type.
 */
export const connectorsRoutes = new Hono<{ Variables: AuthVariables }>()
  .use("*", requireAuth)
  .get("/:userConnectorId/subjects/candidates", async (c) => {
    const rows = await listSubjectCandidates(
      { userConnectorId: c.req.param("userConnectorId"), userId: c.get("userId") },
      connectorDeps,
    );

    const candidates: SubjectCandidate[] = rows.map((row) =>
      SubjectCandidate.parse({
        id: row.id,
        externalId: row.externalId,
        title: row.name,
        nodeType: row.nodeType,
        // possiblyNested is deliberately omitted (optional in the contract) — it was T8's
        // transient sync-time warning, never persisted on `subject`. Never invented here.
      }),
    );

    return c.json(SubjectCandidatesResponse.parse({ candidates }), 200);
  })
  .get("/", async (c) => {
    const rows = await listConnections({ userId: c.get("userId") }, connectorDeps);

    // Bare array (T1's contract: GET /api/connectors is NOT wrapped, unlike
    // SubjectCandidatesResponse) — see packages/contracts/src/connector.ts's doc comment on
    // ConnectorSummary and the T1 dev log for why this one endpoint differs.
    const summaries: ConnectorSummary[] = rows.map((row) =>
      ConnectorSummary.parse({
        id: row.id,
        kind: row.kind,
        workspaceName: row.workspaceName,
        lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
        disconnectedAt: row.disconnectedAt ? row.disconnectedAt.toISOString() : null,
      }),
    );

    return c.json(summaries, 200);
  })
  .post("/:userConnectorId/sync", async (c) => {
    // Thin handler (ADR 04 §6/R2): all orchestration + the transaction live in the Hono-free
    // `syncConnectorSubjects` service (reusable by a future job worker). Ownership failures throw
    // `NotFound` inside the service and are mapped to 404 by `app.onError` — no status branching
    // here. The route's only jobs: take validated inputs and map the domain result to the wire
    // contract (`SyncResult.parse`).
    const result = await syncConnectorSubjects(
      { userConnectorId: c.req.param("userConnectorId"), userId: c.get("userId") },
      connectorDeps,
    );

    return c.json(SyncResult.parse(result), 200);
  })
  .delete("/:userConnectorId", async (c) => {
    // Thin handler (ADR 04 §6/R3): soft-disconnect + best-effort revoke + secret cleanup all live in
    // the Hono-free `disconnectConnector` service. Ownership failure throws NotFound → 404 via
    // onError.
    await disconnectConnector(
      { userConnectorId: c.req.param("userConnectorId"), userId: c.get("userId") },
      connectorDeps,
    );

    return c.json({ status: "disconnected" }, 200);
  });
