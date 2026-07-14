/**
 * Anti-drift, type-level only (no runtime assertions) — resolves the blocker
 * flagged in the T6 dev log entry (docs/pipelines/2026-07-13-auth-api/
 * 02-development-backend.md): the architecture doc (§6) asks for a
 * compile-time check that `auth.$Infer.Session.user` stays assignable to
 * `@ally/contracts`'s `SessionUser`, but `@ally/contracts` must stay free of
 * a `better-auth`/`@ally/db` dependency (so it's safely consumable from
 * `apps/web`). The only direction that avoids both a cycle and that
 * constraint is here: `@ally/auth` (which already depends on `better-auth`)
 * takes on a new, one-way dependency on `@ally/contracts` (see
 * package.json). `@ally/contracts` still knows nothing about `@ally/auth`.
 *
 * This file only needs to typecheck (`bun x tsc --noEmit`) — there is
 * nothing to run. It's still named `*.test.ts` and wired into
 * `test:unit`/`test` (package.json) purely so `bun test` picks it up and
 * confirms the module resolves and compiles as part of the normal test run,
 * not because it makes runtime assertions.
 *
 * Both imports below are `import type` — fully erased at compile time — so
 * this file never triggers `./auth`'s eager `parseEnv(process.env)` fail-fast
 * (see auth.ts) and needs no environment setup at all, unlike auth.test.ts /
 * session.integration.test.ts.
 */
import type { SessionUser } from "@ally/contracts";

import type { auth } from "./auth";

type InferredUser = (typeof auth)["$Infer"]["Session"]["user"];

/**
 * `Date` fields become `string` once they actually cross the wire: Hono's
 * `c.json(...)` calls `JSON.stringify`, which calls `Date.prototype.toJSON()`
 * (an ISO string) for any `Date` value. `SessionUser.createdAt` is
 * `z.iso.datetime()` (a string) for exactly this reason — see the T6 dev log
 * entry. Comparing better-auth's raw in-memory `Date` field directly against
 * that string type would fail to typecheck for a reason that has nothing to
 * do with a real shape drift, so this mapping is applied first.
 */
type Serialized<T> = { [K in keyof T]: T[K] extends Date ? string : T[K] };

/**
 * better-auth's `user.image` is optional (`string | null | undefined`) —
 * absent, not just `null`, is a valid shape from better-auth. `SessionUser`
 * declares `image` as always-present (`string | null`, never `undefined`) —
 * a deliberate wire-contract simplification. This mapper makes every key
 * required and coalesces any `undefined` member of a field's type to `null`,
 * modeling the normalization whoever builds the `GET /me` response (T8) must
 * apply (`image: user.image ?? null`). Documented here so it's a known,
 * intentional requirement for T8, not a silent assumption.
 */
type NormalizeOptional<T> = {
  [K in keyof T]-?: undefined extends T[K] ? Exclude<T[K], undefined> | null : T[K];
};

type NormalizedInferredUser = NormalizeOptional<Serialized<InferredUser>>;

/**
 * `linkedProviders` is NOT part of better-auth's inferred user — it's
 * derived separately, from the user's `account` rows (see
 * packages/contracts/src/auth.ts) — so it's excluded here on purpose; it
 * isn't better-auth's shape to drift.
 */
type MirroredFields = Omit<SessionUser, "linkedProviders">;

/**
 * The anti-drift tripwire: if a better-auth upgrade renames, removes, or
 * changes the type of any field `SessionUser` mirrors (id/name/email/
 * emailVerified/image/createdAt), `NormalizedInferredUser` stops being
 * assignable to `MirroredFields`, this line fails to compile, and
 * `bun x tsc --noEmit` catches it — long before the mismatch could reach a
 * real HTTP response.
 */
const assertSessionUserMirrorsBetterAuth: (user: NormalizedInferredUser) => MirroredFields = (user) => user;
void assertSessionUserMirrorsBetterAuth;
