// Public entry point. `./types` (T5) is the connector abstraction — interfaces only. `./secret-store`
// (T6) is the one real implementation this slice ships: the dev AES-256-GCM `SecretStore` backed
// by `connector_secret`. The Notion `Connector` implementation (T7/T8) is not in this package.
export * from "./types";
export * from "./secret-store";
