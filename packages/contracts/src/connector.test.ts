import { describe, expect, it } from "bun:test";
import {
  ConnectorKind,
  ConnectorSummary,
  NodeType,
  SubjectCandidate,
  SubjectCandidatesResponse,
  SyncResult,
} from "./connector";

const validCandidate: SubjectCandidate = {
  id: "subject_123",
  externalId: "notion_page_abc",
  title: "Cálculo I",
  nodeType: "page",
};

const validSyncResult: SyncResult = {
  topLevelSeen: 5,
  subjectsUpserted: 4,
  subjectsDeleted: 1,
  warnings: [],
};

const validConnectorSummary: ConnectorSummary = {
  id: "user_connector_123",
  kind: "notion",
  workspaceName: "Facultad de Ingeniería",
  lastSyncedAt: new Date("2026-07-14T00:00:00.000Z").toISOString(),
  disconnectedAt: null,
};

describe("ConnectorKind", () => {
  it("accepts the known kinds", () => {
    expect(ConnectorKind.parse("notion")).toBe("notion");
    expect(ConnectorKind.parse("gdrive")).toBe("gdrive");
  });

  it("rejects an unknown kind", () => {
    expect(() => ConnectorKind.parse("dropbox")).toThrow();
  });
});

describe("NodeType", () => {
  it("accepts the known node types", () => {
    expect(NodeType.parse("page")).toBe("page");
    expect(NodeType.parse("database")).toBe("database");
    expect(NodeType.parse("folder")).toBe("folder");
    expect(NodeType.parse("file")).toBe("file");
  });

  it("rejects an unknown node type", () => {
    expect(() => NodeType.parse("block")).toThrow();
  });
});

describe("SubjectCandidate", () => {
  it("accepts a valid candidate without the optional possiblyNested flag", () => {
    expect(SubjectCandidate.parse(validCandidate)).toEqual(validCandidate);
  });

  it("accepts a valid candidate with possiblyNested set", () => {
    const withFlag = { ...validCandidate, possiblyNested: true };
    expect(SubjectCandidate.parse(withFlag)).toEqual(withFlag);
  });

  it("accepts a null title (page/database without a resolvable name)", () => {
    expect(SubjectCandidate.parse({ ...validCandidate, title: null }).title).toBeNull();
  });

  it("rejects a candidate missing a required field", () => {
    const { externalId: _externalId, ...missingExternalId } = validCandidate;
    expect(() => SubjectCandidate.parse(missingExternalId)).toThrow();
  });

  it("rejects an unknown nodeType", () => {
    const malformed: unknown = { ...validCandidate, nodeType: "block" };
    expect(() => SubjectCandidate.parse(malformed)).toThrow();
  });
});

describe("SubjectCandidatesResponse", () => {
  it("accepts a collection of candidates", () => {
    const response = { candidates: [validCandidate] };
    expect(SubjectCandidatesResponse.parse(response)).toEqual(response);
  });

  it("accepts an empty collection", () => {
    expect(SubjectCandidatesResponse.parse({ candidates: [] })).toEqual({ candidates: [] });
  });

  it("rejects a response whose candidates contain a malformed entry", () => {
    const malformed: unknown = {
      candidates: [{ ...validCandidate, nodeType: "block" }],
    };
    expect(() => SubjectCandidatesResponse.parse(malformed)).toThrow();
  });
});

describe("SyncResult", () => {
  it("accepts a valid sync result", () => {
    expect(SyncResult.parse(validSyncResult)).toEqual(validSyncResult);
  });

  it("accepts warnings with entries", () => {
    const withWarnings = { ...validSyncResult, warnings: ["1 top-level page with many child pages"] };
    expect(SyncResult.parse(withWarnings)).toEqual(withWarnings);
  });

  it("rejects non-numeric counters", () => {
    const malformed: unknown = { ...validSyncResult, topLevelSeen: "5" };
    expect(() => SyncResult.parse(malformed)).toThrow();
  });

  it("rejects a missing warnings array", () => {
    const { warnings: _warnings, ...missingWarnings } = validSyncResult;
    expect(() => SyncResult.parse(missingWarnings)).toThrow();
  });
});

describe("ConnectorSummary", () => {
  it("accepts a valid connector summary", () => {
    expect(ConnectorSummary.parse(validConnectorSummary)).toEqual(validConnectorSummary);
  });

  it("accepts nullable workspaceName, lastSyncedAt and disconnectedAt", () => {
    const allNull = {
      ...validConnectorSummary,
      workspaceName: null,
      lastSyncedAt: null,
      disconnectedAt: null,
    };
    expect(ConnectorSummary.parse(allNull)).toEqual(allNull);
  });

  it("accepts a set disconnectedAt (soft-disconnected connector)", () => {
    const disconnected = {
      ...validConnectorSummary,
      disconnectedAt: new Date("2026-07-20T00:00:00.000Z").toISOString(),
    };
    expect(ConnectorSummary.parse(disconnected)).toEqual(disconnected);
  });

  it("rejects an unknown kind", () => {
    const malformed: unknown = { ...validConnectorSummary, kind: "dropbox" };
    expect(() => ConnectorSummary.parse(malformed)).toThrow();
  });
});
