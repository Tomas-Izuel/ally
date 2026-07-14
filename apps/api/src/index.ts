import { app } from "./app";

// Bun-native entry — no @hono/node-server. Bun's `Bun.serve` picks this up
// when the file is run directly (`bun run src/index.ts` / `bun --hot`).
export default {
  fetch: app.fetch,
  port: Bun.env.PORT ? Number(Bun.env.PORT) : 3000,
};
