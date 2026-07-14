import * as z from "zod";

/**
 * Social login providers (see docs/pipelines/2026-07-13-auth-api/00-architecture.md, D3).
 * Single source of truth for the provider set — also used to type `SessionUser.linkedProviders`.
 * Login is identity-only; this enum does NOT imply connector-level OAuth grants (D3).
 */
export const AuthProvider = z.enum(["google", "notion"]);
export type AuthProvider = z.infer<typeof AuthProvider>;

/**
 * Client-facing subset of the better-auth `user` table (packages/db/src/schema/auth.ts),
 * mirroring `auth.$Infer.Session.user` (packages/auth/src/index.ts) field-for-field, plus
 * `linkedProviders` derived from the user's `account` rows (which social providers they've
 * linked their identity to — NOT which connectors they've authorized, see D3).
 *
 * This package has no dependency on `better-auth` or `@ally/db` (by design — it must stay
 * consumable by `apps/web`), so the mirroring here is manual. See the T6 dev log entry in
 * docs/pipelines/2026-07-13-auth-api/02-development-backend.md for the anti-drift caveat this
 * implies and why the architecture doc's suggested type-level assertion isn't implemented here.
 *
 * Deliberately omitted (never sent to the client):
 * - Anything from `account` beyond the derived `linkedProviders` list — no tokens, no accountId,
 *   no accessToken/refreshToken. Nothing sensitive from the OAuth grant ever reaches this shape.
 * - `updatedAt` — not in the architecture doc's explicit SessionUser field list. Adding it later
 *   is a non-breaking, additive change if a consumer needs it.
 */
export const SessionUser = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
  emailVerified: z.boolean(),
  image: z.string().nullable(),
  createdAt: z.iso.datetime(),
  linkedProviders: z.array(AuthProvider),
});
export type SessionUser = z.infer<typeof SessionUser>;

/**
 * Exact shape returned by `GET /me` (T8). The session envelope is intentionally minimal —
 * only `expiresAt`, so the client knows when to force re-auth. It never carries the session
 * token, IP address, or user agent (those stay server-side; see the `session` table).
 */
export const SessionResponse = z.object({
  user: SessionUser,
  session: z.object({
    expiresAt: z.iso.datetime(),
  }),
});
export type SessionResponse = z.infer<typeof SessionResponse>;
