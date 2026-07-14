import { beforeAll, describe, expect, it } from "bun:test";

describe("@ally/db entry point", () => {
  beforeAll(() => {
    // Bun's SQL client is lazy — no network connection is opened until the
    // first query — so a well-formed but unreachable connection string is
    // enough to prove the client wires up correctly without a live database.
    process.env.DATABASE_URL ??= "postgres://user:password@localhost:5432/ally_test";
  });

  it("exports a Drizzle db client and the (empty) schema barrel", async () => {
    const mod = await import("./index");

    expect(mod.db).toBeDefined();
    expect(typeof mod.db.select).toBe("function");
    expect(mod.schema).toBeDefined();
  });
});
