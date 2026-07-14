import { defineConfig } from "drizzle-kit";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    "[@ally/db] DATABASE_URL is not set. Copy packages/db/.env.example " +
      "and provide a valid Postgres connection string before running drizzle-kit.",
  );
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema",
  out: "./migrations",
  dbCredentials: {
    url: connectionString,
  },
});
