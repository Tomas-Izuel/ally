import * as z from "zod";

/**
 * Fail-fast environment schema for the Notion connector's OAuth flow (T7, arch §5.1/§7).
 * Dedicated to the connector — separate from `NOTION_CLIENT_ID`/`NOTION_CLIENT_SECRET`
 * (`@ally/auth`'s login-only Notion app, D3) — hence the `_CONNECTOR_` infix, matching the
 * architecture doc's naming.
 *
 * `BETTER_AUTH_SECRET` is included here too, reused (not duplicated as a new secret) as the HMAC
 * key that signs/verifies the `state` OAuth parameter (see `./state.ts`). This does **not**
 * violate D3 (login/connector token separation) — that decision is about never reusing the
 * *login OAuth token* or better-auth's `account` table for connector data; signing our own
 * short-lived anti-CSRF `state` nonce is an unrelated concern, and reusing the already-provisioned,
 * securely-generated `BETTER_AUTH_SECRET` avoids introducing a second secret to provision/rotate
 * for this slice. Domain separation from better-auth's own use of this secret is achieved via a
 * fixed purpose-tag string mixed into the signed payload (see `./state.ts`), not a different key.
 *
 * Same pattern as `packages/auth/src/env.ts`/`packages/connector-core/src/env.ts`: a pure, exported
 * `parseEnv` (unit-testable without `process.env` tricks). `./index.ts` is this module's actual
 * fail-fast point — it calls `parseEnv(process.env)` when wiring the real routes.
 */
const envSchema = z.object({
  NOTION_CONNECTOR_CLIENT_ID: z.string().min(1, {
    error: "NOTION_CONNECTOR_CLIENT_ID is required",
  }),
  NOTION_CONNECTOR_CLIENT_SECRET: z.string().min(1, {
    error: "NOTION_CONNECTOR_CLIENT_SECRET is required",
  }),
  NOTION_CONNECTOR_REDIRECT_URI: z.url({
    error: "NOTION_CONNECTOR_REDIRECT_URI must be a valid URL, e.g. http://localhost:3000/api/connectors/notion/callback",
  }),
  BETTER_AUTH_SECRET: z.string().min(1, {
    error: "BETTER_AUTH_SECRET is required (reused here to sign the connector OAuth state parameter)",
  }),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    throw new Error(
      `[connectors/notion] Invalid environment configuration:\n${z.prettifyError(result.error)}`,
    );
  }

  return result.data;
}
