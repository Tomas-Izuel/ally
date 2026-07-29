import * as z from "zod";

/**
 * Fail-fast environment schema for the dev `SecretStore` (T6, arch §5.2, D-B).
 *
 * `CONNECTOR_SECRET_KEY` is the AES-256-GCM key used to encrypt `ConnectorCredentials` at rest in
 * `connector_secret`. Encoding: **hex, exactly 64 characters** (32 bytes) — chosen because it's
 * what the documented generation command produces directly (`openssl rand -hex 32`), with no
 * base64 padding/URL-safety edge cases to get wrong. Validated here (format + exact byte length
 * after decoding) so a misconfigured key fails at boot, not on the first encrypt/decrypt call.
 *
 * Same pattern as `packages/auth/src/env.ts`: a pure, exported `parseEnv` function (unit-testable
 * without `process.env` tricks) rather than eager evaluation at import time. `secret-store.ts`'s
 * `createDevSecretStore` is the actual fail-fast point — it calls `parseEnv(process.env)` when
 * constructed, so any consumer that builds a dev `SecretStore` fails immediately on a
 * misconfigured environment.
 */
const HEX_32_BYTES = /^[0-9a-fA-F]{64}$/;

const envSchema = z.object({
  CONNECTOR_SECRET_KEY: z.string().regex(HEX_32_BYTES, {
    error:
      "CONNECTOR_SECRET_KEY must be exactly 64 hex characters (32 bytes) — generate one with: openssl rand -hex 32",
  }),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    throw new Error(
      `[@ally/connector-core] Invalid environment configuration:\n${z.prettifyError(result.error)}`,
    );
  }

  return result.data;
}
