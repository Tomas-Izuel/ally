---
name: zod
description: Zod v4 for validation across the stack — shared contract schemas in a workspace package, backend request validation in Hono via @hono/zod-validator, and frontend form validation in apps/web with TanStack Form. Use when defining schemas, validating request input, wiring form validation, or sharing types between apps/web and apps/api. Covers v3→v4 API changes.
---

# Zod (shared validation)

Zod is the single source of truth for data contracts across `apps/web` (forms) and `apps/api` (request validation). Current major is **Zod 4** — several v3 APIs changed, so don't code from v3 memory. Verify via Context7 (`zod.dev/v4`) when unsure.

## v3 → v4 changes that bite

- **Error formatting**: `.format()` / `.flatten()` are deprecated. Use top-level `z.treeifyError(err)` (nested tree), `z.prettifyError(err)` (human-readable string), `z.flattenError(err)` (`{ formErrors, fieldErrors }`). `err.errors` removed → use **`err.issues`**.
- **Top-level string formats**: `z.email()`, `z.uuid()`, `z.url()`, `z.iso.datetime()`, etc. The chained `z.string().email()` is deprecated.
- **Error customization unified under `error`**: `{ error: "..." }` or `error: (issue) => ...` replaces `message` / `errorMap` / `invalid_type_error` / `required_error`.
- **`z.coerce.*` input type is now `unknown`** (was the primitive in v3).
- **`.merge()` deprecated** → use `.extend(Other.shape)` or object spread `z.object({ ...A.shape, ...B.shape })` (best tsc perf). `.pick`/`.omit`/`.partial`/`.extend` remain.
- Import: `import * as z from "zod"` (v4 docs style; `import { z } from "zod"` still works). Mini variant: `zod/mini`.

## Schema design & inference

1. Define with `z.object({...})`; derive types with `type T = z.infer<typeof Schema>` — never hand-write the interface.
2. Distinguish `z.input<>` vs `z.output<>` when you use transforms/coercion (input ≠ output type).
3. `parse()` when a throw is acceptable (a server boundary you wrap); `safeParse()` when you want `{ success, data | error }` (forms, graceful handling).
4. Compose with `.extend(Other.shape)` / object spread and `.pick`/`.omit`/`.partial`; avoid deprecated `.merge()`.
5. Use `z.coerce.number()/.boolean()/.date()` for string-sourced inputs (query params, form fields).
6. Cross-field rules via `.refine()` / `.superRefine()` — always set a `path` so the issue maps to the right field, and an `error` message.

## Shared schemas in the monorepo (single source of truth)

7. Put contract schemas in a shared workspace package (e.g. `packages/schemas`) that depends on `zod`; export both schemas and inferred types.
8. **Pin one Zod version across the workspace** (pnpm catalog or `overrides`) so front and back share identical `z.infer` types and Standard Schema behavior.
9. Import schemas by package name in both `apps/web` and `apps/api` — one definition drives request validation, response types, and form validation.

## Backend validation — Hono (`@hono/zod-validator`)

10. `zValidator(target, schema)` with target ∈ `'json' | 'query' | 'param' | 'form' | 'header' | 'cookie'`; chain one validator per target on a route.
11. Read validated, typed data via `c.req.valid('json')` inside the handler — no re-parsing.
12. Custom error shape via the third hook arg: `zValidator('json', schema, (result, c) => { if (!result.success) return c.json({ errors: z.treeifyError(result.error) }, 400) })`.
13. Use `z.coerce.*` in `query` / `param` schemas since those arrive as strings.

## Frontend forms — TanStack Form + Zod

14. TanStack Form v1 (`@tanstack/react-form`) consumes **Standard Schema** directly — pass the Zod schema straight to `validators` (`onChange`/`onBlur`/`onSubmit`); **no `@tanstack/zod-form-adapter`** (removed). Requires Zod ≥ 3.24 / Zod 4.
15. Async checks via `onChangeAsync` + `onChangeAsyncDebounceMs` (or `onSubmitAsync`). Read per-field errors from `field.state.meta.errors` / `field.state.meta.isValid`. `onSubmitAsync` can return `{ form, fields: { 'details.email': '...' } }` to set server-side errors on nested fields.

> Note: Zod validates form and response payloads; it does **not** plug into TanStack Query directly. Astro content collections also use Zod schemas (see the `astro` skill).
