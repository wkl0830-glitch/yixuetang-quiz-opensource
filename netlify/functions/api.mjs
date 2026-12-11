import postgres from "postgres";
import { createPostgresAdapter } from "../../src/core/db-adapter.js";
import { handleRequest } from "../../src/core/router.js";

let _sqlClient = null;

function getSqlClient(dbUrl) {
  if (!dbUrl) throw new Error("SUPABASE_DB_URL environment variable is missing");
  if (!_sqlClient) {
    _sqlClient = postgres(dbUrl, {
      ssl: "require",
      max: 5,
      prepare: false, // 相容 Supabase Transaction Pooler (PgBouncer)
    });
  }
  return _sqlClient;
}

export default async function handler(request) {
  const env = process.env;
  const sqlClient = getSqlClient(env.SUPABASE_DB_URL);
  const db = createPostgresAdapter(sqlClient);
  return handleRequest(request, env, db);
}
