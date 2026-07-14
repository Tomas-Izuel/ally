# @ally/auth

Owns the [better-auth](https://better-auth.com) instance configured for social OAuth login
(Google + Notion, **identity-only** — see
`docs/pipelines/2026-07-13-auth-api/00-architecture.md`, decision D3).

**Status:** bootstrap only (T3). No Drizzle schema is wired into the adapter yet.

## Layout

```
src/
  env.ts       # Zod fail-fast schema + parseEnv() for BETTER_AUTH_SECRET/URL,
               # TRUSTED_ORIGINS, GOOGLE_*, NOTION_*
  auth.ts      # betterAuth({ socialProviders: { google, notion }, account, ... })
               # — calls parseEnv(process.env) at module scope (the actual
               # fail-fast point for consumers of this package)
  index.ts     # public entry: re-exports `auth` and `type Session`
```

## Why the Drizzle adapter has no `schema` yet

`drizzleAdapter(db, { provider: "pg" })` is constructed **without** `schema` on
purpose — this is the documented "bootstrap chicken-and-egg" (architecture
doc §5): `better-auth generate` (T4) needs this config, as-is, to author the
`user` / `session` / `account` / `verification` Drizzle tables into
`@ally/db`. Only once those tables exist and are migrated does a later task
(T5) pass `schema` back into this adapter.

## Setup

```bash
cp packages/auth/.env.example packages/auth/.env
# Fill in a real BETTER_AUTH_SECRET (openssl rand -base64 32).
# GOOGLE_*/NOTION_* can stay as placeholders until those OAuth apps are
# registered (external prerequisite, see 01-tasks.md) — everything except
# the real OAuth roundtrip works with dummy values.
```

`@ally/db`'s own `DATABASE_URL` must also be set (see `packages/db/.env.example`)
— this package imports the already-validated `db` client from there.

## D3 — login vs. connector tokens (do not conflate)

This package is **identity-only**. `account.encryptOAuthTokens` and
`account.updateAccountOnSignIn` keep the *login* token fresh and encrypted,
and `auth.api.getAccessToken({ providerId, userId })` remains available as a
sanctioned server-side accessor — but nothing here calls it, and no future
connector (Notion ingestion, Google Drive, etc.) should read the session's
OAuth token by default. Connectors get their own grant via
`user_connector.credentials_ref` (domain schema, out of scope here).

## Deferred (later tasks in this chain — do not implement here)

- **Generate + migrate the Drizzle schema** (T4):
  `better-auth generate --adapter drizzle --config packages/auth/src/auth.ts --output packages/db/src/schema/auth.ts`,
  then the repo's normal `db:generate` → review `.sql` → commit → `db:migrate`
  pipeline. **`better-auth migrate` and `drizzle-kit push` are both banned.**
- **Wire `schema` into the adapter** + a DB-backed integration test using a
  seeded session (no real OAuth roundtrip) (T5).
- Mounting `auth.handler`/`auth.api.getSession` in Hono, the session
  middleware, `requireAuth`, and `GET /me` (T7/T8) — all `apps/api` work.
- `@ally/contracts` session/user shapes (`AuthProvider`, `SessionUser`,
  `SessionResponse`) (T6).

If `packages/auth/src/auth.ts`'s config changes (new provider, new
`account`/`session` option that affects the schema), re-run the `generate`
command above and go through the review → migrate pipeline again — the
Drizzle schema is derived from this config, not hand-maintained.
