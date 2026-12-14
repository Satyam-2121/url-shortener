import { Pool } from "pg";
import dotenv from "dotenv";

dotenv.config();

const configuredPort = process.env.DB_PORT?.trim() || process.env.PGPORT?.trim() || "5432";
const port = Number(configuredPort);
if (!/^\d+$/.test(configuredPort) || port < 1 || port > 65535) {
  throw new Error("DB_PORT must be an integer between 1 and 65535.");
}

export const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
});

// An idle connection can fail outside the scope of any request.
pool.on("error", (error) => {
  console.error("PostgreSQL idle connection error:", error.message);
});
