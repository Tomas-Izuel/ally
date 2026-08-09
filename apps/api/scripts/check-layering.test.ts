import { describe, expect, it } from "bun:test";

import { extractImportSpecifiers, findRestrictedImport } from "./check-layering";

/**
 * Unit tests (TDD, written before `check-layering.ts`'s implementation) for the two pure functions
 * behind `pnpm --filter api lint` (ADR 04 §6/R6). See that file's doc comment for why this exists
 * instead of ESLint's `no-restricted-imports`: `@typescript-eslint/parser` hard-errors against this
 * repo's `typescript@7.0.2` ("typescript-eslint does not support TS 7.0"), and
 * `@typescript-eslint/typescript-estree` used directly crashes on the same TS version inside its
 * `create-program` machinery (`Cannot read properties of undefined (reading 'Cjs')`) — both confirmed
 * by hand, not assumed. A hand-rolled `@babel/parser`-backed ESLint parser was also tried and caused
 * an infinite loop inside ESLint's own `eslint-scope`/`TokenStore` machinery (reproduced twice,
 * confirmed via 100%-CPU hung processes) — not something to ship. This script is the deliberately
 * minimal, dependency-free substitute: it only needs to find `import`/`export ... from` specifiers
 * and `import(...)` calls, which a full parser is not required for.
 */
describe("extractImportSpecifiers", () => {
  it("extracts a single named import", () => {
    expect(extractImportSpecifiers(`import { db } from "@ally/db";`)).toEqual(["@ally/db"]);
  });

  it("extracts a type-only import", () => {
    expect(extractImportSpecifiers(`import type { Database } from "@ally/db";`)).toEqual(["@ally/db"]);
  });

  it("extracts a multi-line named import", () => {
    const source = `import {\n  ConnectorSummary,\n  SyncResult,\n} from "@ally/contracts";`;
    expect(extractImportSpecifiers(source)).toEqual(["@ally/contracts"]);
  });

  it("extracts a bare side-effect import", () => {
    expect(extractImportSpecifiers(`import "./polyfill";`)).toEqual(["./polyfill"]);
  });

  it("extracts a re-export specifier", () => {
    expect(extractImportSpecifiers(`export { foo } from "hono";`)).toEqual(["hono"]);
  });

  it("extracts a dynamic import() call", () => {
    expect(extractImportSpecifiers(`const m = await import("drizzle-orm");`)).toEqual(["drizzle-orm"]);
  });

  it("extracts every specifier in a file with multiple imports", () => {
    const source = [
      `import { Hono } from "hono";`,
      ``,
      `import { db, schema } from "@ally/db";`,
      `import { eq } from "drizzle-orm";`,
    ].join("\n");
    expect(extractImportSpecifiers(source)).toEqual(["hono", "@ally/db", "drizzle-orm"]);
  });

  it("returns an empty array for a file with no imports", () => {
    expect(extractImportSpecifiers(`export const x = 1;`)).toEqual([]);
  });
});

describe("findRestrictedImport", () => {
  it("matches an exact banned specifier", () => {
    expect(findRestrictedImport(["@ally/db"], ["@ally/db", "drizzle-orm"])).toBe("@ally/db");
  });

  it("matches a banned specifier's subpath (e.g. hono/utils/foo bans under \"hono\")", () => {
    expect(findRestrictedImport(["hono/utils/http-status"], ["hono"])).toBe("hono/utils/http-status");
  });

  it("does not false-positive on an unrelated package that merely starts with the same text", () => {
    // "hono" must not ban "hono-something-else" (a different, unrelated package name).
    expect(findRestrictedImport(["hono-something-else"], ["hono"])).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(findRestrictedImport(["zod", "@ally/contracts"], ["@ally/db", "drizzle-orm"])).toBeNull();
  });
});
