---
name: hono-bun
description: Idiomatic Hono (v4) on the Bun runtime for the apps/api backend — sub-app routing, typed end-to-end contracts (chained methods + AppType + hc/testClient), boundary validation, centralized error handling, streaming/SSE, auth middleware, testing with bun:test, and Bun-native serving/Docker deploy. Use when building or editing API routes, middleware, or the server entry.
---

# Hono + Bun (apps/api)

`apps/api` is a **Bun + Hono v4** TypeScript API. It talks to Postgres + pgvector and Redis, integrates AWS Bedrock, and deploys as an arm64 Docker container to AWS. Tests run with `bun test`.

Two things a generic Hono doc gets wrong and this skill locks in: **end-to-end typed contracts** (which silently break if routes aren't chained) and **Bun-native seams**. Verify current APIs via Context7 (`/llmstxt/hono_dev_llms-full_txt`, `/oven-sh/bun`) when unsure.

## Structure & middleware

1. **One `Hono` instance per domain** (`oauth`, `crypto`, `queue`, `ingest`, `completion`, …), mounted with `app.route('/authors', authors)` in a thin `index.ts`. Keep handlers out of the root app.
2. **Type the app with an `Env` generic** — `new Hono<{ Variables; Bindings }>()` — so `c.var` / `c.get` are typed across middleware and handlers.
3. **Register middleware before routes**; order is top-down. Scope with path globs: `app.use('/api/*', logger())`, auth on its own prefix.

## Typed end-to-end contracts (CRITICAL)

4. **Define routes as chained methods** — `new Hono().post(...).get(...)`. Breaking the chain silently drops type inference for RPC / `testClient`.
5. **Export `type AppType = typeof api`** and consume it from clients with `hc<AppType>(baseUrl)` for a typed RPC client. Derive payloads with `InferRequestType` / `InferResponseType`.
6. **Validate every boundary with `zValidator(...)`** from `@hono/zod-validator` and read validated data via `c.req.valid('json'|'query'|'param'|'form')` — never touch raw `c.req` for validated input. (Schema details live in the `zod` skill; share schemas from the workspace package.)

## Errors

7. **Centralize in `app.onError`**: for `HTTPException` return `err.getResponse()`; otherwise log and return a generic 500 — don't leak internals.
8. **Throw `new HTTPException(status, { message, cause })`** from handlers/middleware instead of ad-hoc `c.json(err, 500)`. Constructor status wins over any custom `res` status.
9. **Add a top-level `app.notFound()`** on the root app for a consistent 404 shape.

## Streaming

10. Use `hono/streaming`: `streamSSE(c, cb)` for SSE (loop while `!stream.aborted`, use `writeSSE`/`sleep`); `streamText`/`stream` for token streaming (e.g. Bedrock output). Check `stream.aborted` to stop work when the client disconnects.

## Auth

11. Prefer built-in middleware — `bearerAuth({ token | verifyToken })`, `jwt({ secret, alg })`; read `c.get('jwtPayload')` typed via `JwtVariables`.
12. For custom auth, use `createMiddleware<{ Variables: {...} }>` to set typed context (`c.set('user', ...)`); pull secrets from `Bun.env` inside the middleware so they're read at request time. Respect the existing `crypto/` and `oauth/` domains.

## Testing (`bun test`)

13. Drive the app directly: `app.request('/path')` or `app.fetch(new Request(...))`, asserting on `res.status` / `res.json()`. Use `testClient(app)` for type-safe route calls. Mock external services (Bedrock, Notion, network) — keep tests deterministic and offline. This is the red-green loop from the `tdd` skill.

## Bun-native serving & deploy

14. Serve by `export default app` (default port 3000) or `export default { port, fetch: app.fetch }`. Use `hono/bun`'s `serveStatic` for assets; dev via `bun run --hot src/index.ts`.
15. Deploy on `oven/bun:1` (arm64) Docker: copy `package.json` + `bun.lock`, `bun install --production --frozen-lockfile`, `CMD ["bun", "src/index.ts"]`. Optionally `bun build --compile --bytecode --minify --target=bun` in a builder stage for a lean single-binary image. Bind the port from env. Baseline **Bun 1.2+**.
