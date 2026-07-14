import { createMiddleware } from "hono/factory";

import type { SessionVariables } from "./session";

/**
 * Context variables guaranteed present for every route mounted behind this
 * guard: everything `SessionVariables` already carries (T7), plus `userId` —
 * the tenant id every future domain route uses to scope its data access
 * (architecture doc §5: "Punto donde nace la tenancy que todo el modelo
 * usa"). `user`/`session` stay typed as nullable here (same type as
 * `SessionVariables`) because Hono's context typing is per-app-instance, not
 * per-request-state — see routes/me.ts for how a handler behind this guard
 * asserts the non-null guarantee this middleware actually provides at
 * runtime.
 */
export type AuthVariables = SessionVariables & {
  userId: string;
};

/**
 * Guard for protected routes. Reuses `sessionMiddleware`'s work (T7) — it
 * never calls `auth.api.getSession` itself; it only reads `c.get("user")`,
 * already populated (or `null`) earlier in the chain by `sessionMiddleware`.
 * `null` → 401 with a consistent JSON error shape (`{ error: string }`);
 * otherwise lets the request through and exposes `userId` for every
 * downstream handler.
 */
export const requireAuth = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const user = c.get("user");

  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  c.set("userId", user.id);
  await next();
});
