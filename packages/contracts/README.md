# @ally/contracts

Shared Zod schemas and inferred TypeScript types consumed by both `apps/api`
and `apps/web`, so request/response contracts are defined once and can't
drift between frontend and backend.

**Status:** scaffold only, sin implementación. No schema is defined yet
(see `src/index.ts`).

## Layout

```
src/
  index.ts  # empty barrel — schemas land here
```

## Deferred

- **Schemas.** None exist yet — this task only wires the package shape
  (`package.json`, `tsconfig.json`, empty barrel).
- **Tests.** Test-first: `*.test.ts` files land alongside each schema when
  it's implemented, not before — there's no behavior to test yet. Run with
  `bun test` once they exist.
