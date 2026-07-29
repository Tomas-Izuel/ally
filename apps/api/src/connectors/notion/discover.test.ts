import { describe, expect, it } from "bun:test";

import type { DiscoveredSubject } from "@ally/connector-core";
import { discoverSubjects, type ExistingSubject } from "./discover";

function subject(overrides: Partial<DiscoveredSubject> = {}): DiscoveredSubject {
  return {
    externalId: "page-1",
    externalParentId: null,
    nodeType: "page",
    title: "Cálculo I",
    ...overrides,
  };
}

function existing(overrides: Partial<ExistingSubject> = {}): ExistingSubject {
  return {
    id: "subject-uuid-1",
    externalId: "page-1",
    deletedAt: null,
    ...overrides,
  };
}

describe("discoverSubjects — pure function, no I/O", () => {
  it("plans an upsert for every discovered candidate, regardless of prior state", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a" }), subject({ externalId: "b" })],
      existing: [],
    });

    expect(plan.upserts).toHaveLength(2);
    expect(plan.upserts.map((u) => u.externalId).sort()).toEqual(["a", "b"]);
  });

  it("applies the Untitled fallback when title is null (subject.name is NOT NULL, T4 follow-up)", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a", title: null })],
      existing: [],
    });

    expect(plan.upserts[0]!.name).toBe("Untitled");
  });

  it("keeps the real title when present", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a", title: "Física II" })],
      existing: [],
    });

    expect(plan.upserts[0]!.name).toBe("Física II");
  });

  it("carries nodeType and externalParentId through unchanged", () => {
    const plan = discoverSubjects({
      discovered: [
        subject({ externalId: "row-1", nodeType: "database", externalParentId: "data-source-abc" }),
      ],
      existing: [],
    });

    expect(plan.upserts[0]).toMatchObject({
      externalId: "row-1",
      nodeType: "database",
      externalParentId: "data-source-abc",
    });
  });

  it("does not plan a delete for a subject that is still discovered", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a" })],
      existing: [existing({ id: "s1", externalId: "a", deletedAt: null })],
    });

    expect(plan.deleteIds).toHaveLength(0);
  });

  it("plans a soft-delete for an active existing subject that vanished from discovery (P10)", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a" })], // "b" no longer discovered
      existing: [
        existing({ id: "s-a", externalId: "a", deletedAt: null }),
        existing({ id: "s-b", externalId: "b", deletedAt: null }),
      ],
    });

    expect(plan.deleteIds).toEqual(["s-b"]);
  });

  it("does not re-plan a delete for a subject that is already soft-deleted", () => {
    const plan = discoverSubjects({
      discovered: [],
      existing: [existing({ id: "s-a", externalId: "a", deletedAt: new Date("2026-01-01") })],
    });

    expect(plan.deleteIds).toHaveLength(0);
  });

  it("revives an already soft-deleted subject that reappears — it's just another upsert", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a" })],
      existing: [existing({ id: "s-a", externalId: "a", deletedAt: new Date("2026-01-01") })],
    });

    expect(plan.upserts.map((u) => u.externalId)).toEqual(["a"]);
    expect(plan.deleteIds).toHaveLength(0);
  });

  it("surfaces a warning for a possiblyNested candidate without blocking the plan", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a", title: "Facultad", possiblyNested: true })],
      existing: [],
    });

    expect(plan.upserts).toHaveLength(1);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("Facultad");
  });

  it("produces no warnings when nothing is flagged possiblyNested", () => {
    const plan = discoverSubjects({
      discovered: [subject({ externalId: "a" }), subject({ externalId: "b" })],
      existing: [],
    });

    expect(plan.warnings).toHaveLength(0);
  });

  it("is pure — calling it twice with the same input produces deep-equal output", () => {
    const input = {
      discovered: [subject({ externalId: "a" }), subject({ externalId: "b", title: null })],
      existing: [existing({ id: "s-c", externalId: "c", deletedAt: null })],
    };

    expect(discoverSubjects(input)).toEqual(discoverSubjects(input));
  });
});
