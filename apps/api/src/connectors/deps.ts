import { createDevSecretStore, type SecretStore } from "@ally/connector-core";
import { db, type Database } from "@ally/db";

import { resolveConnector } from "./registry";

/**
 * Composition root for the connector application services (ADR 04 §4). This is the ONE app-side
 * module that reaches for the concrete `@ally/db` client and constructs the real `SecretStore` — so
 * `*.service.ts` / `*.queries.ts` stay dependency-injected (and Hono-free), and the HTTP routes
 * never import `@ally/db` to build these themselves. A future job-worker entrypoint builds its own
 * `ConnectorDeps` the same way; tests pass fakes.
 */
export interface ConnectorDeps {
  db: Database;
  secretStore: SecretStore;
  resolveConnector: typeof resolveConnector;
}

export const connectorDeps: ConnectorDeps = {
  db,
  secretStore: createDevSecretStore({ db }),
  resolveConnector,
};
