import type { Context, Next } from "hono";

import { auth, type Session } from "@ally/auth";

/**
 * Hono context Variables populated by `sessionMiddleware`. Shared with
 * `app.ts` so every mounted route sees the same typed `user`/`session`.
 */
export type SessionVariables = {
  user: Session["user"] | null;
  session: Session["session"] | null;
};

/**
 * Reads the session for every request via `auth.api.getSession` and
 * populates the Hono context — it only reads and populates, it never
 * blocks. `null` (no session) is a normal, expected outcome, not an error:
 * the 401 guard for routes that require auth is `requireAuth` (T8), not
 * this middleware.
 *
 * Degrades to `null` (never throws/500s) if the session lookup itself
 * fails — e.g. the database is unreachable — per architecture doc §5/§7
 * ("Fallos & rollback": "Si getSession falla (DB caída), el middleware
 * degrada a null (401, no 500)").
 */
export async function sessionMiddleware(c: Context<{ Variables: SessionVariables }>, next: Next) {
  try {
    const result = await auth.api.getSession({ headers: c.req.raw.headers });

    c.set("user", result?.user ?? null);
    c.set("session", result?.session ?? null);
  } catch {
    c.set("user", null);
    c.set("session", null);
  }

  await next();
}
