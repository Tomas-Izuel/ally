import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";

import { auth } from "@ally/auth";

import { connectorsRoutes } from "./connectors/routes";
import { notionConnectorRoutes } from "./connectors/notion/routes";
import { DomainError, type DomainErrorCode } from "./lib/errors";
import { sessionMiddleware, type SessionVariables } from "./middleware/session";
import { health } from "./routes/health";
import { me } from "./routes/me";

// ADR 04 §5 — the single place that maps a domain error `code` to an HTTP status. Nothing else in
// the app branches on error type: services/query functions throw `DomainError`s (Hono-free), routes
// let them bubble, and this handler is the only translator to HTTP.
const DOMAIN_ERROR_STATUS: Record<DomainErrorCode, 404 | 403 | 409 | 400> = {
  NotFound: 404,
  Forbidden: 403,
  Conflict: 409,
  DomainValidation: 400,
};

/**
 * Central error handler (`app.onError`). Domain errors map to their status carrying `err.message`
 * (services own that message — for `NotFound` it's the tenancy-safe default "Not found", never
 * leaking existence). `HTTPException`s (e.g. `requireAuth`'s 401) pass through via their own
 * response. Anything else is an unexpected bug/infra failure → generic 500 that never leaks the
 * error's message or stack; logged server-side for observability.
 */
export function handleAppError(err: Error, c: Context): Response {
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  if (err instanceof DomainError) {
    return c.json({ error: err.message }, DOMAIN_ERROR_STATUS[err.code]);
  }
  console.error("[app.onError] unhandled error:", err);
  return c.json({ error: "Internal Server Error" }, 500);
}

/** Unmatched routes get the same tenancy-neutral `{error:"Not found"}` shape as a thrown NotFound. */
export function handleNotFound(c: Context): Response {
  return c.json({ error: "Not found" }, 404);
}

// Root app stays thin: one Hono instance per domain, mounted here.
//
// `sessionMiddleware` is registered first (`.use("*", ...)`) — Hono composes
// matched handlers for a request in registration order, so it must come
// before every route that should see a populated `c.get("user")`/
// `c.get("session")`, including `/api/auth/*` itself (matches better-auth's
// own Hono integration example).
//
// `/api/auth/*` is mounted directly on the root app (not as a domain
// sub-app like `/health`) because better-auth owns and validates its own
// routes internally (sign-in/social, OAuth callbacks, get-session,
// sign-out, ...) — see architecture doc §5 and better-auth's Hono
// integration guide. `auth.handler` is a plain `(Request) => Promise<Response>`,
// so it's handed `c.req.raw` directly.
//
// `/api/connectors/notion` (T7) is a dedicated OAuth flow for the Notion connector — separate from
// `/api/auth/*` (D3, docs/pipelines/2026-07-14-notion-connector/00-architecture.md §5.1): different
// consent, different credential store (`connector_secret`, never better-auth's `account` table),
// independent lifecycle from the login session.
//
// `/api/connectors` (T9) is the connector-*agnostic* surface (sync/candidates/list/disconnect) —
// mounted separately from `/api/connectors/notion` since it must apply to any future connector
// kind, not just Notion. `sync` originally (T8) lived under `/api/connectors/notion/...`; moved
// here in a T9 follow-up refactor to match arch §5.1's generic path — see connectors/routes.ts's
// doc comment for the full account.
export const app = new Hono<{ Variables: SessionVariables }>()
  .use("*", sessionMiddleware)
  .route("/health", health)
  .route("/me", me)
  .route("/api/connectors", connectorsRoutes)
  .route("/api/connectors/notion", notionConnectorRoutes)
  .on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw))
  .onError(handleAppError)
  .notFound(handleNotFound);

// Exported for future end-to-end typed contracts (hc<AppType>(...)).
export type AppType = typeof app;
