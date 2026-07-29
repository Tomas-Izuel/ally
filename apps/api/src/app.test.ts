import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import { app, handleAppError, handleNotFound } from "./app";
import { Conflict, DomainValidation, Forbidden, NotFound } from "./lib/errors";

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

/**
 * ADR 04 §5 — central error mapping. Exercised through a standalone probe Hono app wired with the
 * exact same `handleAppError`/`handleNotFound` exported from `./app` (not a re-implementation) —
 * same convention as `middleware/require-auth.test.ts`'s probe app, and it means this test needs
 * no DB/session setup at all (a `DomainError` is a plain thrown object, no HTTP context required to
 * produce one).
 */
describe("app.onError / app.notFound (ADR 04 §5)", () => {
  const probeApp = new Hono()
    .onError(handleAppError)
    .notFound(handleNotFound)
    .get("/throw/not-found", () => {
      throw new NotFound();
    })
    .get("/throw/forbidden", () => {
      throw new Forbidden("nope");
    })
    .get("/throw/conflict", () => {
      throw new Conflict("already exists");
    })
    .get("/throw/domain-validation", () => {
      throw new DomainValidation("bad input");
    })
    .get("/throw/http-exception", () => {
      throw new HTTPException(418, { message: "I'm a teapot" });
    })
    .get("/throw/plain-error", () => {
      throw new Error("something exploded with a secret stack trace");
    });

  it("maps NotFound to 404 with the exact tenancy shape (not err.message)", async () => {
    const res = await probeApp.request("/throw/not-found");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("maps Forbidden to 403", async () => {
    const res = await probeApp.request("/throw/forbidden");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "nope" });
  });

  it("maps Conflict to 409", async () => {
    const res = await probeApp.request("/throw/conflict");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already exists" });
  });

  it("maps DomainValidation to 400", async () => {
    const res = await probeApp.request("/throw/domain-validation");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad input" });
  });

  it("passes an HTTPException through via its own getResponse()", async () => {
    const res = await probeApp.request("/throw/http-exception");
    expect(res.status).toBe(418);
  });

  it("maps any other Error to a generic 500 without leaking its message", async () => {
    const res = await probeApp.request("/throw/plain-error");
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain("secret stack trace");
  });

  it("handleNotFound gives an unmatched route the same {error:'Not found'} shape", async () => {
    const res = await probeApp.request("/this-route-does-not-exist-at-all");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });
});
