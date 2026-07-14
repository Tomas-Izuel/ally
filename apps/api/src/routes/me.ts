import { Hono } from "hono";

import { AuthProvider, SessionResponse } from "@ally/contracts";
import { db } from "@ally/db";

import { requireAuth, type AuthVariables } from "../middleware/require-auth";

const KNOWN_PROVIDERS = new Set(AuthProvider.options);

/**
 * The only protected route in this planning (T8). Every future domain route
 * reuses `requireAuth` the same way: `.use("*", requireAuth)` first in the
 * chain, then handlers that trust `c.get("userId")` as the tenant.
 */
export const me = new Hono<{ Variables: AuthVariables }>().use("*", requireAuth).get("/", async (c) => {
  // Non-null: requireAuth already returned 401 above if there was no
  // session. sessionMiddleware (T7) always sets user/session together, from
  // the same auth.api.getSession() result (see middleware/session.ts), so a
  // non-null user implies a non-null session.
  const user = c.get("user")!;
  const session = c.get("session")!;
  const userId = c.get("userId");

  // linkedProviders (SessionUser, @ally/contracts): which social providers
  // this user has an `account` row for — derived here, not stored anywhere.
  // Never includes tokens (D3, architecture doc §4).
  const accountRows = await db.query.account.findMany({
    where: (account, { eq }) => eq(account.userId, userId),
    columns: { providerId: true },
  });

  const linkedProviders = [...new Set(accountRows.map((row) => row.providerId))].filter(
    (providerId): providerId is AuthProvider => KNOWN_PROVIDERS.has(providerId as AuthProvider),
  );

  // Two transformations documented in packages/auth/src/
  // session-user.contract.test.ts (T6 anti-drift): createdAt (Date -> ISO
  // string, since SessionResponse validates the JSON that actually crosses
  // the wire) and image (better-auth's optional field -> `?? null`).
  const body = SessionResponse.parse({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      image: user.image ?? null,
      createdAt: user.createdAt.toISOString(),
      linkedProviders,
    },
    session: {
      expiresAt: session.expiresAt.toISOString(),
    },
  });

  return c.json(body);
});
