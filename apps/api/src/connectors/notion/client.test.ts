import { describe, expect, it } from "bun:test";

import { createNotionConnector } from "./client";

const clientId = "test-connector-client-id";
const clientSecret = "test-connector-client-secret-do-not-leak-me";

function fakeFetchResponse(body: unknown, init?: { ok?: boolean; status?: number }) {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? (init?.ok === false ? 400 : 200),
  });
}

describe("createNotionConnector — buildAuthorizationUrl", () => {
  it("builds the Notion authorize URL with owner=user, client_id, redirect_uri, response_type, state", () => {
    const connector = createNotionConnector({ clientId, clientSecret });

    const url = new URL(
      connector.buildAuthorizationUrl({
        state: "signed-state-value",
        redirectUri: "http://localhost:3000/api/connectors/notion/callback",
      }),
    );

    expect(url.origin + url.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(url.searchParams.get("owner")).toBe("user");
    expect(url.searchParams.get("client_id")).toBe(clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/connectors/notion/callback",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("signed-state-value");
  });

  it("kind is notion", () => {
    const connector = createNotionConnector({ clientId, clientSecret });
    expect(connector.kind).toBe("notion");
  });
});

describe("createNotionConnector — exchangeCode", () => {
  it("POSTs to the token endpoint with Basic auth + Notion-Version header + the documented body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = url.toString();
      capturedInit = init;
      return fakeFetchResponse({
        access_token: "notion-access-token-value",
        refresh_token: "notion-refresh-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });
    };

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(capturedUrl).toBe("https://api.notion.com/v1/oauth/token");
    expect(capturedInit?.method).toBe("POST");

    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("Authorization")).toBe(
      `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    );
    expect(headers.get("Notion-Version")).toBe("2026-03-11");
    expect(headers.get("Content-Type")).toBe("application/json");

    const body = JSON.parse(capturedInit?.body as string);
    expect(body).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-value",
      redirect_uri: "http://localhost:3000/api/connectors/notion/callback",
    });
  });

  it("maps a successful token response to ConnectorCredentials", async () => {
    const fetchFn = async () =>
      fakeFetchResponse({
        access_token: "notion-access-token-value",
        refresh_token: "notion-refresh-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    const credentials = await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(credentials.accessToken).toBe("notion-access-token-value");
    expect(credentials.refreshToken).toBe("notion-refresh-token-value");
    expect(credentials.workspaceId).toBe("workspace-abc");
    expect(credentials.workspaceName).toBe("Test Workspace");
    expect(credentials.raw?.bot_id).toBe("bot-abc");
  });

  it("handles a response with no refresh_token (nullable per Notion's docs)", async () => {
    const fetchFn = async () =>
      fakeFetchResponse({
        access_token: "notion-access-token-value",
        workspace_id: "workspace-abc",
        workspace_name: "Test Workspace",
        bot_id: "bot-abc",
      });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    const credentials = await connector.exchangeCode({
      code: "auth-code-value",
      redirectUri: "http://localhost:3000/api/connectors/notion/callback",
    });

    expect(credentials.accessToken).toBe("notion-access-token-value");
    expect(credentials.refreshToken).toBeUndefined();
  });

  it("throws a clear, non-leaking error when the token endpoint responds with a non-2xx status", async () => {
    const fetchFn = async () => fakeFetchResponse({ error: "invalid_grant" }, { status: 400 });

    const connector = createNotionConnector({ clientId, clientSecret, fetchFn });

    let thrown: unknown;
    try {
      await connector.exchangeCode({
        code: "bad-code",
        redirectUri: "http://localhost:3000/api/connectors/notion/callback",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("400");
    expect(message).not.toContain(clientSecret);
  });
});

describe("createNotionConnector — refresh (stubbed, T7 scope)", () => {
  it("throws (rotation policy is an open product decision, not implemented yet)", async () => {
    const connector = createNotionConnector({ clientId, clientSecret });

    await expect(
      connector.refresh?.({
        accessToken: "access",
        refreshToken: "refresh",
      }),
    ).rejects.toThrow();
  });
});

describe("createNotionConnector — listTopLevel (not implemented, T8 scope)", () => {
  it("throws when iterated — discovery is T8's job, not T7's", async () => {
    const connector = createNotionConnector({ clientId, clientSecret });

    async function consume() {
      for await (const _item of connector.listTopLevel({ accessToken: "access" })) {
        // never reached
      }
    }

    await expect(consume()).rejects.toThrow(/T8/);
  });
});
