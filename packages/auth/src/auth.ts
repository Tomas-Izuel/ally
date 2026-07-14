import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

import { db } from "@ally/db";

import { parseEnv } from "./env";

// Fail-fast: any consumer that imports this module (directly or via
// ./index) triggers env validation immediately.
const env = parseEnv(process.env);

/**
 * Bootstrap-only better-auth instance (T3, architecture doc §5 "Bootstrap
 * chicken-and-egg"). The Drizzle adapter is intentionally constructed
 * WITHOUT a `schema`: `better-auth generate` (T4) needs this config as-is to
 * author the `user`/`session`/`account`/`verification` tables into
 * @ally/db. Only once those tables exist and are migrated does T5 wire
 * `schema` back into this adapter.
 *
 * D3 (architecture doc §4): login is identity-only for both providers.
 * `auth.api.getAccessToken({ providerId, userId })` remains available as a
 * sanctioned server-side accessor, but nothing in this package calls it or
 * hands the login token to any connector.
 */
export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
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
