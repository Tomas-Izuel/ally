# @ally/auth

Owns the [better-auth](https://better-auth.com) instance configured for social OAuth login
(Google + Notion, **identity-only** — see
`docs/pipelines/2026-07-13-auth-api/00-architecture.md`, decision D3).

**Status:** T3 + T4 + T5 done. The Drizzle schema (`user`/`session`/`account`/`verification`) has
been generated into `@ally/db` and migrated into the local Postgres — see
`packages/db/src/schema/auth.ts` and `packages/db/migrations/0000_wakeful_captain_cross.sql`.
The adapter now has `schema` wired in (T5) and is verified against a real Postgres — see
"Testing" below.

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

## Why the Drizzle adapter didn't have `schema` at first (T3/T4), and now does (T5)

`drizzleAdapter(db, { provider: "pg" })` was constructed **without** `schema` at
first, on purpose — the documented "bootstrap chicken-and-egg" (architecture
doc §5): `better-auth generate` (T4) needed this config, as-is, to author the
`user` / `session` / `account` / `verification` Drizzle tables into
`@ally/db`. Now that those tables exist and are migrated, `auth.ts` passes
`schema` (imported from `@ally/db`) back into the adapter, so better-auth maps
its models onto the real Drizzle table objects instead of just inferring
table names.

## Testing

Two separate `bun test` invocations, wired through `package.json`'s `test`
script — **do not run bare `bun test`** (see "Why two invocations" below):

```bash
docker compose up -d               # from the repo root — Postgres must be healthy
bun run test                       # runs test:unit then test:integration

# or individually:
bun run test:unit                  # env.test.ts + auth.test.ts — no DB needed
bun run test:integration            # session.integration.test.ts — needs live Postgres
```

`session.integration.test.ts` (T5) seeds a `user` + `account` row directly via
`@ally/db` (no better-auth involved), then uses a throwaway auxiliary
`betterAuth()` instance — sharing the exact same `db`/`schema`/`secret` as the
real `auth` — with better-auth's own `testUtils()` plugin
(`better-auth/plugins`) to mint a validly HMAC-signed session for that seeded
user without an OAuth roundtrip. It then calls the **real** `auth.api
.getSession` and asserts it returns the seeded user. See the file's header
comment for why hand-signing the cookie was rejected (better-auth's cookie
signature scheme isn't part of its public export surface). Teardown deletes
the seeded user; `ON DELETE CASCADE` on `session.user_id`/`account.user_id`
(migration `0000_wakeful_captain_cross.sql`) removes the rest.

**Why two invocations:** `bun test` runs every matched file in one process
sharing `process.env` and the module cache. `auth.test.ts` (T3) seeds fake
env vars via `??=` and expects those exact dummy values back; the
integration test needs a **real** `DATABASE_URL`/`BETTER_AUTH_SECRET`. Since
whichever file's `beforeAll` runs first wins the `??=` race, running them
together intermittently breaks one or the other. Splitting into two `bun
test` processes (via the `test` script) gives each its own `process.env`.
**If you add another unit test file**, add it to `test:unit`/the `test`
script's first invocation, not a bare glob.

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

## Regenerating the Drizzle schema (T4 — read before re-running `generate`)

The installed CLI is `@better-auth/cli@1.4.21` (invoked via `bun x @better-auth/cli`,
**not** `bun x better-auth` — the `better-auth` package itself has no bin). Its
`generate` command has **no `--adapter` flag** in this version (unlike some docs/blog
posts) — it only takes `--config`/`--output`/`--cwd`/`--yes`, and infers the adapter from
whatever `betterAuth({...})` config you point it at.

**The literal command from the architecture/tasks docs does NOT work as written:**

```bash
# This fails:
bun x @better-auth/cli generate --config packages/auth/src/auth.ts --output packages/db/src/schema/auth.ts
# → "Couldn't read your auth config. Error: Cannot find module 'bun'"
```

**Root cause:** the CLI loads `--config` through `jiti` (a Node-based TS loader), which
implements its own module resolution and has no notion of Bun's virtual `"bun"` module.
`packages/auth/src/auth.ts` imports `db` from `@ally/db`, whose `src/client.ts` does
`import { SQL } from "bun"` — that import is unresolvable under jiti, regardless of
whether the CLI itself is invoked via `bun x` or `npx`. This is a structural
Bun-native-code vs. Node-based-codegen-tool incompatibility, not a config mistake.

**Workaround (what T4 actually did) — a generation-only stand-in config:**

`generate` never issues real queries against `db` — it only inspects the adapter's
static options (`provider`, field names) to emit Drizzle table code. So: temporarily
create a config file *identical to `auth.ts`'s options* but with an inert placeholder
in place of the real `@ally/db`-backed `db`, run the CLI against that, then delete it.

```ts
// packages/auth/src/_generate-only.config.ts (TEMPORARY — do not commit)
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

const dbStub = {} as unknown as Parameters<typeof drizzleAdapter>[0];

export const auth = betterAuth({
  database: drizzleAdapter(dbStub, { provider: "pg" }),
  secret: "dev-only-dummy-secret-not-for-production-use-1234",
  baseURL: "http://localhost:3000",
  trustedOrigins: ["http://localhost:5173"],
  socialProviders: {
    google: { clientId: "dummy-google-client-id", clientSecret: "dummy-google-client-secret" },
    notion: { clientId: "dummy-notion-client-id", clientSecret: "dummy-notion-client-secret" },
  },
  account: {
    encryptOAuthTokens: true,
    updateAccountOnSignIn: true,
    accountLinking: { enabled: true, trustedProviders: ["google", "notion"] },
  },
});
```

```bash
bun x @better-auth/cli generate \
  --config packages/auth/src/_generate-only.config.ts \
  --output packages/db/src/schema/auth.ts \
  --yes
rm packages/auth/src/_generate-only.config.ts
```

**If `packages/auth/src/auth.ts`'s config changes** (new provider, new `account`/
`session` option that affects the schema): update both the real `auth.ts` **and** this
stand-in's options in lockstep, re-run the command above, then go through the repo's
normal pipeline: `pnpm --filter @ally/db db:generate` → **read the `.sql` by eye** →
commit schema + `.sql` together → `pnpm --filter @ally/db db:migrate`.
**`better-auth migrate` and `drizzle-kit push` are both banned.**

`drizzle-kit migrate`/`generate` also need a Node-compatible Postgres driver as a
devDependency of `@ally/db` purely for the CLI's own connection (unrelated to the
app's runtime driver, which stays on `drizzle-orm/bun-sql`) — `postgres` was added for
this; see `packages/db/package.json`.

## Deferred (later tasks in this chain — do not implement here)

- `@ally/contracts` session/user shapes (`AuthProvider`, `SessionUser`,
  `SessionResponse`) (T6).
- Mounting `auth.handler`/`auth.api.getSession` in Hono, the session
  middleware, `requireAuth`, and `GET /me` (T7/T8) — all `apps/api` work.
- The real OAuth roundtrip (Google/Notion) — validated manually/E2E once the
  OAuth apps are registered, not by unit tests.
