import { describe, expect, it } from "bun:test";
import { Hono } from "hono";

import type { Session } from "@ally/auth";

import { requireAuth, type AuthVariables } from "./require-auth";

/**
 * T8 — tests requireAuth in isolation from sessionMiddleware/Postgres.
 * requireAuth never calls auth.api.getSession itself (T7's sessionMiddleware
 * already did that, earlier in app.ts's chain) — it only reads whatever is
 * already in context. So this probe app fakes that upstream step with a
 * trivial preceding middleware instead of seeding a real signed session (see
 * routes/me.test.ts for the end-to-end version through the real app + a real
 * seeded session, which is what the T8 acceptance criteria asks for).
 */
describe("requireAuth (T8)", () => {
  const probeApp = new Hono<{ Variables: AuthVariables }>()
    .use("*", async (c, next) => {
      const fakeUserId = c.req.header("x-fake-user-id");
      c.set("user", fakeUserId ? ({ id: fakeUserId } as Session["user"]) : null);
      c.set("session", null);
      await next();
    })
    .use("*", requireAuth)
    .get("/__protected", (c) => c.json({ userId: c.get("userId") }));

  it("returns 401 with a consistent error shape when there is no user in context", async () => {
    const res = await probeApp.request("/__protected");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  it("lets the request through and exposes userId when a user is in context", async () => {
    const res = await probeApp.request("/__protected", {
      headers: { "x-fake-user-id": "user-123" },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: "user-123" });
  });
});
