import { describe, expect, it } from "bun:test";

import { Conflict, DomainError, DomainValidation, Forbidden, NotFound } from "./errors";

describe("DomainError taxonomy (ADR 04 §5)", () => {
  it("NotFound is a DomainError with code=NotFound and a sensible default message", () => {
    const err = new NotFound();
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("NotFound");
    expect(err.message).toBe("Not found");
  });

  it("Forbidden is a DomainError with code=Forbidden", () => {
    const err = new Forbidden();
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("Forbidden");
  });

  it("Conflict is a DomainError with code=Conflict", () => {
    const err = new Conflict();
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("Conflict");
  });

  it("DomainValidation is a DomainError with code=DomainValidation", () => {
    const err = new DomainValidation();
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("DomainValidation");
  });

  it("each accepts a custom message that overrides the default", () => {
    expect(new NotFound("custom").message).toBe("custom");
    expect(new Forbidden("custom").message).toBe("custom");
    expect(new Conflict("custom").message).toBe("custom");
    expect(new DomainValidation("custom").message).toBe("custom");
  });

  it("a plain Error is never a DomainError (distinguishes domain errors from bugs/infra failures)", () => {
    expect(new Error("boom")).not.toBeInstanceOf(DomainError);
  });

  it("sets .name to the concrete class name (useful in logs/stack traces)", () => {
    expect(new NotFound().name).toBe("NotFound");
    expect(new Forbidden().name).toBe("Forbidden");
  });
});
