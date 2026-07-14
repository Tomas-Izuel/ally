import { Hono } from "hono";

import { health } from "./routes/health";

// Root app stays thin: one Hono instance per domain, mounted here.
// Auth routes/middleware land in later tasks (T7) — out of scope for T2.
export const app = new Hono().route("/health", health);

// Exported for future end-to-end typed contracts (hc<AppType>(...)).
export type AppType = typeof app;
