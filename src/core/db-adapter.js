/**
 * 統一資料庫轉接層：讓同一份標準 SQL 業務邏輯同時支援 Cloudflare D1 與 Supabase PostgreSQL
 */

/**
 * 將 SQLite / 標準 `?` 佔位符轉換為 PostgreSQL `$1, $2, ...`（忽略單引號字串內的 `?`）
 */
export function convertPlaceholdersToPg(sql) {
  let out = "";
  let idx = 0;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === "?" && !inSingleQuote) {
      idx += 1;
      out += `$${idx}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 包裝 Cloudflare D1 物件（維持一致介面）
 */
export function createD1Adapter(d1) {
  if (!d1) throw new Error("D1 binding (env.DB) is missing");
  return d1;
}

/**
 * 包裝 `postgres` (postgres.js) 連線，提供與 Cloudflare D1 相容的 API：
 * db.prepare(sql).bind(...params).first() / .all() / .run() 與 db.batch(stmts)
 */
export function createPostgresAdapter(sqlClient) {
  if (!sqlClient) throw new Error("Postgres client is missing");

  function makePrepared(rawSql, boundArgs = []) {
    const pgSql = convertPlaceholdersToPg(rawSql);
    const safeArgs = boundArgs.map((v) => (v === undefined ? null : v));
    return {
      _pgSql: pgSql,
      _args: safeArgs,
      bind(...args) {
        return makePrepared(rawSql, args);
      },
      async first(colName) {
        const rows = await sqlClient.unsafe(pgSql, safeArgs);
        const row = rows?.[0] ?? null;
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async all() {
        const rows = await sqlClient.unsafe(pgSql, safeArgs);
        return { results: Array.from(rows || []), success: true };
      },
      async run() {
        const runSql = /^\s*INSERT\s+INTO\b/i.test(pgSql) && !/\bRETURNING\b/i.test(pgSql)
          ? `${pgSql.replace(/;\s*$/, "")} RETURNING *`
          : pgSql;
        const res = await sqlClient.unsafe(runSql, safeArgs);
        return {
          success: true,
          meta: {
            changes: Number(res?.count || 0),
            last_row_id: res?.[0]?.id ?? null,
          },
        };
      },
    };
  }

  return {
    prepare(rawSql) {
      return makePrepared(rawSql, []);
    },
    async batch(stmts) {
      if (!Array.isArray(stmts) || stmts.length === 0) return [];
      return sqlClient.begin(async (tx) => {
        const results = [];
        for (const stmt of stmts) {
          const rows = await tx.unsafe(stmt._pgSql, stmt._args || []);
          results.push({
            results: Array.from(rows || []),
            success: true,
            meta: { changes: Number(rows?.count || 0) },
          });
        }
        return results;
      });
    },
  };
}
