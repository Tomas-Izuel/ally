import { Hono } from "hono";

// Chained methods (not split across statements) so type inference for
// RPC/testClient consumers stays intact — see the hono-bun skill.
export const health = new Hono().get("/", (c) => c.json({ status: "ok" }));
