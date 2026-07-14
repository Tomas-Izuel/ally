import * as z from "zod";

/**
 * Fail-fast environment schema for @ally/auth.
 *
 * `DATABASE_URL` is deliberately NOT validated here: @ally/db already fails
 * fast on it (see packages/db/src/client.ts), and this package consumes the
 * already-validated `db` client from there rather than a raw connection
 * string — re-validating it here would be a second source of truth.
 */
const envSchema = z.object({
  BETTER_AUTH_SECRET: z.string().min(1, {
    error: "BETTER_AUTH_SECRET is required (generate one with: openssl rand -base64 32)",
  }),
  BETTER_AUTH_URL: z.url({
    error: "BETTER_AUTH_URL must be a valid URL, e.g. http://localhost:3000",
  }),
  TRUSTED_ORIGINS: z
    .string()
    .min(1, { error: "TRUSTED_ORIGINS is required, e.g. http://localhost:5173" })
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    )
    .refine((origins) => origins.length > 0, {
      error: "TRUSTED_ORIGINS is required, e.g. http://localhost:5173",
    }),
  GOOGLE_CLIENT_ID: z.string().min(1, { error: "GOOGLE_CLIENT_ID is required" }),
  GOOGLE_CLIENT_SECRET: z.string().min(1, { error: "GOOGLE_CLIENT_SECRET is required" }),
  NOTION_CLIENT_ID: z.string().min(1, { error: "NOTION_CLIENT_ID is required" }),
  NOTION_CLIENT_SECRET: z.string().min(1, { error: "NOTION_CLIENT_SECRET is required" }),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Parses and validates a raw environment source. Exported as a pure function
 * — rather than also eagerly evaluating `process.env` at this module's
 * import time — so it's directly unit-testable without relying on
 * module-cache reimport tricks, and so importing `./env` alone (e.g. from a
 * test) never throws on its own. `auth.ts` is the actual fail-fast point: it
 * calls `parseEnv(process.env)` at its own module scope, so any consumer
 * that imports the `auth` instance still fails immediately on a
 * misconfigured environment.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    throw new Error(`[@ally/auth] Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }

  return result.data;
}
