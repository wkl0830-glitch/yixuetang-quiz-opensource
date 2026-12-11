import assert from "node:assert/strict";
import { convertPlaceholdersToPg, createPostgresAdapter } from "../src/core/db-adapter.js";
import { selectZenModel, hasAiConfigured } from "../src/core/ai-gateway.js";
import { handleRequest } from "../src/core/router.js";

// 1. 測試 SQL ? -> $1, $2 轉換（含單引號字串內含 ? 的防呆）
assert.equal(
  convertPlaceholdersToPg("SELECT * FROM quiz_users WHERE username=? AND name='who?' AND role=?"),
  "SELECT * FROM quiz_users WHERE username=$1 AND name='who?' AND role=$2"
);

// 2. 測試 Postgres Adapter 與 batch 交易
const executed = [];
const mockSqlClient = {
  async unsafe(sql, args) {
    executed.push({ sql, args });
    if (sql.startsWith("SELECT 1")) return [{ ok: 1 }];
    const rows = [{ id: 42, name: "王小明" }];
    rows.count = 1;
    return rows;
  },
  async begin(fn) {
    const tx = {
      async unsafe(sql, args) {
        executed.push({ tx: true, sql, args });
        const rows = [];
        rows.count = 1;
        return rows;
      },
    };
    return fn(tx);
  },
};

const pgDb = createPostgresAdapter(mockSqlClient);
const firstRow = await pgDb.prepare("SELECT * FROM quiz_users WHERE username=?").bind("50101").first();
assert.equal(firstRow.name, "王小明");
assert.equal(executed[0].sql, "SELECT * FROM quiz_users WHERE username=$1");

const allRes = await pgDb.prepare("SELECT * FROM quiz_users WHERE role=?").bind("學生").all();
assert.equal(allRes.results.length, 1);

const insRes = await pgDb.prepare("INSERT INTO quiz_live_sessions (class_name, quiz_name) VALUES (?,?)").bind("501", undefined).run();
assert.equal(insRes.meta.last_row_id, 42);
assert.match(executed[2].sql, /RETURNING \*/);
assert.equal(executed[2].args[1], null);

const batchRes = await pgDb.batch([
  pgDb.prepare("DELETE FROM quiz_sessions WHERE expires_at < ?").bind("2026-01-01"),
  pgDb.prepare("INSERT INTO quiz_sessions (token, username, expires_at) VALUES (?,?,?)").bind("t1", "50101", "2026-12-31"),
]);
assert.equal(batchRes.length, 2);
assert.equal(executed[2].tx, true);

// 3. 測試 AI 閘道多金鑰偵測與模型選擇
assert.equal(hasAiConfigured({}), false);
assert.equal(hasAiConfigured({ GEMINI_API_KEY: "AIza-test" }), true);
assert.equal(selectZenModel({ action: "socratic_chat", provider: "vertex" }), "gemini-3.5-flash-lite");
assert.equal(selectZenModel({ action: "socratic_chat", has_image: true, provider: "gemini_studio" }), "gemini-2.5-flash");
assert.equal(selectZenModel({ action: "socratic_chat", provider: "openai" }), "gpt-4o-mini");

// 4. 測試 Router /api/health
const healthReq = new Request("https://example.com/api/health", {
  method: "GET",
  headers: { Origin: "https://school.netlify.app" },
});
const healthRes = await handleRequest(healthReq, { SCHOOL_YEAR: "115", GEMINI_API_KEY: "AIza-test" }, pgDb);
assert.equal(healthRes.status, 200);
const healthJson = await healthRes.json();
assert.equal(healthJson.ok, true);
assert.equal(healthJson.db, true);
assert.equal(healthJson.aiEnabled, true);
assert.equal(healthJson.schoolYear, "115");

console.log("All adapter, AI gateway, and router tests passed!");
