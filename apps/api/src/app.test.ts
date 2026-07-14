import { describe, expect, it } from "bun:test";

import { app } from "./app";

describe("GET /health", () => {
  it("returns 200 with a status ok payload", async () => {
    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("/api/auth/* mount (T7)", () => {
  it("routes to better-auth's handler instead of 404ing", async () => {
    // `get-session` is a real better-auth route (GET|POST /api/auth/get-session).
    // No cookie is sent, so this only proves the wildcard mount routes into
    // `auth.handler` — it is not a session/middleware test (see
    // src/middleware/session.test.ts for that).
    const res = await app.request("/api/auth/get-session");

    expect(res.status).not.toBe(404);
  });

  it("404s on a path outside /api/auth/* that better-auth doesn't own", async () => {
    const res = await app.request("/api/auth/this-route-does-not-exist");

    expect(res.status).toBe(404);
  });
});
