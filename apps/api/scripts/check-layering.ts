/**
 * `pnpm --filter api lint` (ADR 04 §6/R6) — mechanical enforcement of the two layering invariants
 * the connector refactor (R1–R5) established by hand:
 *
 *   1. `**\/routes.ts` (the HTTP boundary) must never import `@ally/db` or `drizzle-orm` — routes
 *      call a `*.service.ts` (e.g. the connector-agnostic `connectors.service.ts`), never
 *      persistence directly.
 *   2. `**\/*.service.ts` must never import `hono`/`hono/*` — services must stay Hono-free so a
 *      future job worker (`src/worker.ts`) can call the same functions without dragging in Hono.
 *      Services (including `connectors.service.ts`) are still free to import `@ally/db` — this is
 *      NOT a persistence ban, only a Hono ban.
 *
 * **Why this is a hand-rolled script instead of ESLint's `no-restricted-imports`:** this repo runs
 * `typescript@7.0.2`, and the entire typescript-eslint toolchain is currently broken against it,
 * confirmed two different ways while building this: (a) `@typescript-eslint/parser` hard-errors
 * ("typescript-eslint does not support TS 7.0" — it `require("typescript")`s and checks the major
 * version itself); (b) `@typescript-eslint/typescript-estree` used directly instead crashes deeper,
 * inside its `create-program` machinery (`Cannot read properties of undefined (reading 'Cjs')`),
 * because TS 7's rewritten Compiler API surface no longer matches what that code expects. A
 * hand-rolled ESLint parser (`@babel/parser`'s TS syntax plugin, which never touches the `typescript`
 * package and parses correctly on its own) was also tried, but wiring its output into ESLint's own
 * `Linter` caused an infinite loop inside ESLint's `eslint-scope`/`TokenStore` internals — reproduced
 * twice as 100%-CPU hung processes, not something to ship. Tracked upstream:
 * https://github.com/typescript-eslint/typescript-eslint/issues/10940. Revisit this file (delete it,
 * restore `eslint.config.mjs` with `@typescript-eslint/parser`) once that's fixed upstream.
 *
 * Scope-appropriate substitute: both invariants are pure "does this file's import specifier list
 * contain a banned name" checks — a real parser's semantic understanding (scopes, types) buys
 * nothing here. Extracting specifiers via `extractImportSpecifiers` and matching them via
 * `findRestrictedImport` is enough, and is unit-tested in `./check-layering.test.ts`.
 */
import { readFile } from "node:fs/promises";

const ROUTES_GLOB = new Bun.Glob("**/routes.ts");
const SERVICE_GLOB = new Bun.Glob("**/*.service.ts");

const ROUTES_BANNED = ["@ally/db", "drizzle-orm"];
const SERVICE_BANNED = ["hono"];

/**
 * Pulls every module specifier a file imports/re-exports/dynamically-imports from its source text:
 * `import ... from "X"` (incl. `import type` and multi-line named imports), bare `import "X"`,
 * `export ... from "X"`, and `import("X")`. Deliberately regex-based, not a real parser — see this
 * module's doc comment for why a full TS parser isn't available/safe here right now, and why a real
 * parser isn't needed for this specific check anyway.
 */
export function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  // `from\s+["']...["']` covers `import ... from "X"` and `export ... from "X"` (both static forms
  // always have a `from` keyword right before the specifier string in this codebase's style).
  const fromPattern = /\bfrom\s+["']([^"']+)["']/g;
  // Bare side-effect imports (`import "X";`) have no `from` — matched separately.
  const bareImportPattern = /\bimport\s+["']([^"']+)["']/g;
  // Dynamic `import("X")`.
  const dynamicImportPattern = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

  for (const pattern of [fromPattern, bareImportPattern, dynamicImportPattern]) {
    for (const match of source.matchAll(pattern)) {
      specifiers.push(match[1]!);
    }
  }

  return specifiers;
}

/**
 * Returns the first specifier that matches a banned name exactly OR is a subpath of one
 * (`"hono/utils/foo"` matches banned `"hono"`), or `null` if none match. Prefix matching requires a
 * `/` boundary so an unrelated package that merely starts with the same characters (e.g. a
 * hypothetical `"hono-something-else"`) is never a false positive.
 */
export function findRestrictedImport(specifiers: string[], banned: string[]): string | null {
  for (const specifier of specifiers) {
    for (const name of banned) {
      if (specifier === name || specifier.startsWith(`${name}/`)) {
        return specifier;
      }
    }
  }
  return null;
}

interface Violation {
  file: string;
  specifier: string;
  reason: string;
}

async function checkGlob(glob: Bun.Glob, cwd: string, banned: string[], reason: string): Promise<Violation[]> {
  const violations: Violation[] = [];
  for await (const file of glob.scan({ cwd, absolute: false })) {
    const source = await readFile(`${cwd}/${file}`, "utf8");
    const hit = findRestrictedImport(extractImportSpecifiers(source), banned);
    if (hit) {
      violations.push({ file, specifier: hit, reason });
    }
  }
  return violations;
}

async function main() {
  const cwd = `${import.meta.dir}/../src`;

  const violations = [
    ...(await checkGlob(
      ROUTES_GLOB,
      cwd,
      ROUTES_BANNED,
      "routes.ts must not touch persistence directly — call a service instead (ADR 04 §6).",
    )),
    ...(await checkGlob(
      SERVICE_GLOB,
      cwd,
      SERVICE_BANNED,
      "*.service.ts must stay Hono-free so a future job worker can reuse it (ADR 04 §3).",
    )),
  ];

  if (violations.length > 0) {
    console.error("Layering check failed:\n");
    for (const v of violations) {
      console.error(`  src/${v.file}: forbidden import "${v.specifier}"\n    ${v.reason}`);
    }
    process.exit(1);
  }

  console.log("Layering check passed (no routes.ts importing @ally/db/drizzle-orm, no *.service.ts importing hono).");
}

if (import.meta.main) {
  await main();
}
