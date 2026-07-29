/**
 * Domain error taxonomy (ADR 04 `docs/architecture/04-backend-layering.md` §5). **Hono-free** by
 * design — this module must be importable by `*.service.ts`/`*.queries.ts` (and, eventually, the
 * worker entrypoint, §3) without dragging in `hono`. Services/query functions throw these;
 * `apps/api/src/app.ts`'s single `onError` handler is the ONLY place that maps a `code` to an HTTP
 * status. Nothing else branches on error type — routes never inspect `err.code`.
 */
export type DomainErrorCode = "NotFound" | "Forbidden" | "Conflict" | "DomainValidation";

export abstract class DomainError extends Error {
  abstract readonly code: DomainErrorCode;

  constructor(message: string) {
    super(message);
    // `new.target.name` is the concrete subclass (e.g. "NotFound"), not "DomainError" — useful in
    // logs/stack traces to see exactly which domain error fired.
    this.name = new.target.name;
  }
}

/** Row doesn't exist, belongs to someone else, or its id was malformed — all three are
 * indistinguishable on purpose (tenancy non-enumeration, ADR §5/§0.5). */
export class NotFound extends DomainError {
  readonly code = "NotFound" as const;
  constructor(message = "Not found") {
    super(message);
  }
}

/** Caller is authenticated but not allowed to perform this specific action (distinct from
 * `NotFound`'s "don't even confirm it exists" — use only when existence is already public/known). */
export class Forbidden extends DomainError {
  readonly code = "Forbidden" as const;
  constructor(message = "Forbidden") {
    super(message);
  }
}

/** The requested operation conflicts with the current state of the resource (e.g. a uniqueness
 * invariant the caller's action would violate). */
export class Conflict extends DomainError {
  readonly code = "Conflict" as const;
  constructor(message = "Conflict") {
    super(message);
  }
}

/** Input was well-formed at the HTTP boundary (already past `zValidator`) but violates a business
 * rule only the service/domain layer knows about. */
export class DomainValidation extends DomainError {
  readonly code = "DomainValidation" as const;
  constructor(message = "Invalid input") {
    super(message);
  }
}
