import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";

import * as schema from "./schema/index";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    "[@ally/db] DATABASE_URL is not set. Copy packages/db/.env.example " +
      "and provide a valid Postgres connection string before importing @ally/db.",
  );
}

// `SQL` (Bun's native Postgres client) is lazy — it does not open a
// connection until the first query, so constructing it here at import
// time is cheap and doesn't require a live database.
const client = new SQL(connectionString);

// Passing the (currently empty) schema barrel wires up `db.query.*`
// relational-API typing now, so it needs no changes once tables land.
export const db = drizzle({ client, schema });

export type Database = typeof db;
