import { describe, expect, it } from "bun:test";
import type {
  Connector,
  ConnectorCredentials,
  DiscoveredSubject,
  SecretStore,
} from "./types";

/**
 * Type-level test for T5's connector-core interfaces. There is no runtime logic to exercise here
 * (T5 is interfaces only, zero implementation) and the repo has no dedicated type-testing library
 * (e.g. `tsd`/`expect-type`) to establish a convention from — so this file is the minimal pattern
 * chosen instead: construct fake objects *typed as* each exported interface, which makes
 * `tsc --noEmit` (this package's `typecheck` script) fail loudly the moment a shape changes
 * (missing field, renamed method, wrong parameter/return type), and back that up with trivial
 * `bun test` runtime assertions on the fakes so `bun test` isn't a no-op. Read together:
 * `bun test` proves the fakes behave as their declared type says; `bun run typecheck` is the actual
 * shape-drift gate. Both must stay green.
 */

const fakeCredentials: ConnectorCredentials = {
  accessToken: "fake-access-token",
  refreshToken: "fake-refresh-token",
  workspaceId: "workspace-123",
  workspaceName: "Test Workspace",
  raw: { bot_id: "bot-1" },
};

const fakeDiscoveredSubject: DiscoveredSubject = {
  externalId: "page-abc",
  externalParentId: null,
  nodeType: "page",
  title: "Cálculo I",
  possiblyNested: true,
};

async function* fakeListTopLevel(
  credentials: ConnectorCredentials,
): AsyncIterable<DiscoveredSubject> {
  expect(credentials.accessToken).toBe(fakeCredentials.accessToken);
  yield fakeDiscoveredSubject;
}

const fakeConnector: Connector = {
  kind: "notion",
  buildAuthorizationUrl: ({ state, redirectUri }) =>
    `https://api.notion.com/v1/oauth/authorize?state=${state}&redirect_uri=${redirectUri}`,
  exchangeCode: async ({ code }) => ({ ...fakeCredentials, raw: { code } }),
  refresh: async (credentials) => credentials,
  revoke: async () => {},
  listTopLevel: fakeListTopLevel,
};

const fakeSecretStore: SecretStore = {
  put: async (userConnectorId, _credentials, ref) =>
    ref ?? `secret://connector/generated-id-for-${userConnectorId}`,
  get: async (ref) => ({ ...fakeCredentials, raw: { ref } }),
  delete: async () => {},
};

describe("ConnectorCredentials", () => {
  it("accepts a fully-populated shape (access + refresh token, workspace, raw extras)", () => {
    expect(fakeCredentials.accessToken).toBe("fake-access-token");
    expect(fakeCredentials.refreshToken).toBe("fake-refresh-token");
  });

  it("accepts the minimal shape — only accessToken is required", () => {
    const minimal: ConnectorCredentials = { accessToken: "only-this" };
    expect(minimal.refreshToken).toBeUndefined();
    expect(minimal.workspaceId).toBeUndefined();
  });
});

describe("DiscoveredSubject", () => {
  it("has no `id` field — it is the pre-persistence shape (unlike SubjectCandidate)", () => {
    expect((fakeDiscoveredSubject as { id?: unknown }).id).toBeUndefined();
  });

  it("accepts a null externalParentId (true top-level object)", () => {
    expect(fakeDiscoveredSubject.externalParentId).toBeNull();
  });

  it("accepts possiblyNested omitted (the common case)", () => {
    const withoutFlag: DiscoveredSubject = {
      externalId: "page-def",
      externalParentId: "database-xyz",
      nodeType: "database",
      title: null,
    };
    expect(withoutFlag.possiblyNested).toBeUndefined();
    expect(withoutFlag.title).toBeNull();
  });
});

describe("Connector", () => {
  it("builds an authorization URL from state + redirectUri", () => {
    const url = fakeConnector.buildAuthorizationUrl({
      state: "signed-state",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });
    expect(url).toContain("signed-state");
  });

  it("exchanges a code for credentials", async () => {
    const credentials = await fakeConnector.exchangeCode({
      code: "oauth-code",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });
    expect(credentials.accessToken).toBe(fakeCredentials.accessToken);
  });

  it("refresh is optional but, when present, returns credentials", async () => {
    expect(fakeConnector.refresh).toBeDefined();
    const refreshed = await fakeConnector.refresh?.(fakeCredentials);
    expect(refreshed?.accessToken).toBe(fakeCredentials.accessToken);
  });

  it("revoke is optional (T9) but, when present, resolves with no return value", async () => {
    expect(fakeConnector.revoke).toBeDefined();
    await expect(fakeConnector.revoke?.(fakeCredentials)).resolves.toBeUndefined();
  });

  it("listTopLevel yields DiscoveredSubject items via AsyncIterable, not a Promise<array>", async () => {
    const seen: DiscoveredSubject[] = [];
    for await (const candidate of fakeConnector.listTopLevel(fakeCredentials)) {
      seen.push(candidate);
    }
    expect(seen).toEqual([fakeDiscoveredSubject]);
  });
});

describe("SecretStore", () => {
  it("put without a ref returns a freshly generated ref, scoped to the given userConnectorId", async () => {
    const ref = await fakeSecretStore.put("user-connector-1", fakeCredentials);
    expect(ref).toBe("secret://connector/generated-id-for-user-connector-1");
  });

  it("put with an existing ref echoes that same ref back (update-in-place semantics)", async () => {
    const existingRef = "secret://connector/already-exists";
    const ref = await fakeSecretStore.put("user-connector-1", fakeCredentials, existingRef);
    expect(ref).toBe(existingRef);
  });

  it("get resolves credentials for a ref", async () => {
    const credentials = await fakeSecretStore.get("secret://connector/some-id");
    expect(credentials.accessToken).toBe(fakeCredentials.accessToken);
  });

  it("delete resolves without a return value", async () => {
    await expect(fakeSecretStore.delete("secret://connector/some-id")).resolves.toBeUndefined();
  });
});
