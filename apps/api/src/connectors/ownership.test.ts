import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { db, schema } from "@ally/db";

import { findOwnedUserConnector, isValidUuid } from "./ownership";

describe("isValidUuid", () => {
  it("accepts a well-formed UUID", () => {
    expect(isValidUuid("6b3b900f-0c44-4431-884e-13b04e733dad")).toBe(true);
  });

  it("rejects a non-UUID string", () => {
    expect(isValidUuid("not-a-uuid")).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isValidUuid("")).toBe(false);
  });
});

/**
 * `findOwnedUserConnector` — shared tenant-isolation lookup for T9's generic connector endpoints
 * (candidates, list, disconnect). Exercised against real Postgres (same convention as every other
 * DB-touching test in this slice).
 */
describe("findOwnedUserConnector (real Postgres)", () => {
  const seededUserId = crypto.randomUUID();
  const otherUserId = crypto.randomUUID();
  let notionConnectorId: string;
  let activeId: string;
  let disconnectedId: string;

  beforeAll(async () => {
    await db.insert(schema.user).values([
      { id: seededUserId, name: "Ownership Seed", email: `ownership-${seededUserId}@example.test`, emailVerified: true },
      { id: otherUserId, name: "Ownership Other", email: `ownership-other-${otherUserId}@example.test`, emailVerified: true },
    ]);

    const notionConnector = await db.query.connector.findFirst({
      where: (c, { eq: eqCol }) => eqCol(c.kind, "notion"),
    });
    if (!notionConnector) {
      throw new Error("T2 seed (connector kind=notion) not found — run `pnpm --filter @ally/db db:seed`");
    }
    notionConnectorId = notionConnector.id;

    const [active] = await db
      .insert(schema.userConnector)
      .values({
        userId: seededUserId,
        connectorId: notionConnectorId,
        credentialsRef: "secret://connector/placeholder-active",
        workspaceId: "workspace-ownership-active",
      })
      .returning({ id: schema.userConnector.id });
    activeId = active!.id;

    const [disconnected] = await db
      .insert(schema.userConnector)
      .values({
        userId: seededUserId,
        connectorId: notionConnectorId,
        credentialsRef: "secret://connector/placeholder-disconnected",
        workspaceId: "workspace-ownership-disconnected",
        disconnectedAt: new Date(),
      })
      .returning({ id: schema.userConnector.id });
    disconnectedId = disconnected!.id;
  });

  afterAll(async () => {
    await db.delete(schema.user).where((await import("drizzle-orm")).eq(schema.user.id, seededUserId));
    await db.delete(schema.user).where((await import("drizzle-orm")).eq(schema.user.id, otherUserId));
  });

  it("returns the row when it exists, is owned by the caller, and is active", async () => {
    const row = await findOwnedUserConnector({ userConnectorId: activeId, userId: seededUserId, requireActive: true });
    expect(row?.id).toBe(activeId);
  });

  it("includes the joined connector kind — needed to dispatch the right Connector impl (T9 sync move)", async () => {
    const row = await findOwnedUserConnector({ userConnectorId: activeId, userId: seededUserId, requireActive: true });
    expect(row?.kind).toBe("notion");
  });

  it("returns null for a nonexistent id", async () => {
    const row = await findOwnedUserConnector({
      userConnectorId: crypto.randomUUID(),
      userId: seededUserId,
      requireActive: true,
    });
    expect(row).toBeNull();
  });

  it("returns null for a malformed (non-UUID) id, without querying Postgres", async () => {
    const row = await findOwnedUserConnector({ userConnectorId: "not-a-uuid", userId: seededUserId, requireActive: true });
    expect(row).toBeNull();
  });

  it("returns null when the row belongs to someone else", async () => {
    const row = await findOwnedUserConnector({ userConnectorId: activeId, userId: otherUserId, requireActive: true });
    expect(row).toBeNull();
  });

  it("returns null for a disconnected row when requireActive is true", async () => {
    const row = await findOwnedUserConnector({
      userConnectorId: disconnectedId,
      userId: seededUserId,
      requireActive: true,
    });
    expect(row).toBeNull();
  });

  it("returns a disconnected row when requireActive is false (read-only endpoints)", async () => {
    const row = await findOwnedUserConnector({
      userConnectorId: disconnectedId,
      userId: seededUserId,
      requireActive: false,
    });
    expect(row?.id).toBe(disconnectedId);
  });
});
