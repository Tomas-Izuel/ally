import { Hono } from "hono";

import { auth } from "@ally/auth";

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
export const app = new Hono<{ Variables: SessionVariables }>()
  .use("*", sessionMiddleware)
  .route("/health", health)
  .route("/me", me)
  .on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw));

// Exported for future end-to-end typed contracts (hc<AppType>(...)).
export type AppType = typeof app;
