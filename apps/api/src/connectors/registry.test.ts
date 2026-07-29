import { describe, expect, it } from "bun:test";

import { resolveConnector } from "./registry";

describe("resolveConnector", () => {
  it("resolves the notion kind to a Connector whose kind matches", () => {
    const connector = resolveConnector("notion");
    expect(connector.kind).toBe("notion");
  });

  it("throws a clear error for a kind with no registered implementation (impossible state today)", () => {
    // "gdrive" is a real ConnectorKind (contracts, Release 2.0) but has no implementation yet —
    // this is a server-side impossible-state, not user input, hence a thrown error rather than a
    // 4xx (the caller, e.g. the sync/disconnect route, lets this propagate as a 500).
    expect(() => resolveConnector("gdrive")).toThrow(/gdrive/);
  });
});
