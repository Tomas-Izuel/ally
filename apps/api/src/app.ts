import { Hono } from "hono";

import { auth } from "@ally/auth";

import { connectorsRoutes } from "./connectors/routes";
import { notionConnectorRoutes } from "./connectors/notion/routes";
import { sessionMiddleware, type SessionVariables } from "./middleware/session";
import { health } from "./routes/health";
import { me } from "./routes/me";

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
  .on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw));

// Exported for future end-to-end typed contracts (hc<AppType>(...)).
export type AppType = typeof app;
