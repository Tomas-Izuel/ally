import type { Connector } from "@ally/connector-core";
import type { ConnectorKind } from "@ally/contracts";

import { notionConnector } from "./notion";

/**
 * Resolves the `Connector` implementation for a `user_connector`'s joined `connector.kind` (T9
 * sync-move refactor — the seam the generic `/api/connectors` router needs now that `sync` and
 * disconnect's revoke are connector-agnostic endpoints that must dispatch by kind instead of
 * hardcoding Notion).
 *
 * Minimal registry, not a plugin system — one real entry (`notion`) today, matching this slice's
 * anti-over-abstraction stance (arch §5.3: "una impl de Connector... no soportan plugins
 * hipotéticos"). This is exactly where Google Drive (Release 2.0) plugs in: add a `gdrive` case
 * here, nothing else in `../routes.ts` changes.
 *
 * An unmapped kind is an impossible state today, not user input — the `connector` catalog table
 * only has a `notion` seed row (T2), so `user_connector.connector_id` can never actually join to a
 * `gdrive` row in this codebase yet. Throws (surfaces as a 500 to the caller) rather than
 * returning a 4xx, since a 4xx would imply the *caller* did something wrong.
 */
export function resolveConnector(kind: ConnectorKind): Connector {
  switch (kind) {
    case "notion":
      return notionConnector;
    default:
      throw new Error(`[connectors] no Connector implementation registered for kind "${kind}"`);
  }
}
