import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

import { db, schema } from "@ally/db";

import { parseEnv } from "./env";

// Fail-fast: any consumer that imports this module (directly or via
// ./index) triggers env validation immediately.
const env = parseEnv(process.env);

/**
 * better-auth instance (T3: bootstrap config; T5: schema wired back in).
 *
 * The bootstrap chicken-and-egg (architecture doc §5) is now closed: T4
 * generated + migrated the `user`/`session`/`account`/`verification` tables
 * into @ally/db from this same config (minus `schema`, which didn't exist
 * yet to pass). Now that those tables exist, `schema` is passed back to the
 * Drizzle adapter so better-auth maps its models onto the actual Drizzle
 * table objects (not just table-name inference) for every query it runs.
 *
 * D3 (architecture doc §4): login is identity-only for both providers.
 * `auth.api.getAccessToken({ providerId, userId })` remains available as a
 * sanctioned server-side accessor, but nothing in this package calls it or
 * hands the login token to any connector.
 */
export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema,
  }),

  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  trustedOrigins: env.TRUSTED_ORIGINS,

  socialProviders: {
    google: {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    },
    notion: {
      clientId: env.NOTION_CLIENT_ID,
      clientSecret: env.NOTION_CLIENT_SECRET,
    },
  },

  account: {
    encryptOAuthTokens: true,
    updateAccountOnSignIn: true,
    accountLinking: {
      enabled: true,
      trustedProviders: ["google", "notion"],
    },
  },
});
