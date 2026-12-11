# AGENTS.md — AI 代理自動架設指南（ChatGPT / Claude / OpenCode / Antigravity）

當使用者（老師）請你協助架設本專案「益學堂開源題庫系統」時，請嚴格依照以下步驟執行與引導：

## 1. 確認部署平台（擇一）
先詢問老師要使用哪一種免費雲端組合：
- **方案 A：Cloudflare Workers + Pages + D1**（適合已安裝 Node.js 與 `wrangler` CLI）
- **方案 B：Netlify + Supabase (PostgreSQL)**（適合習慣網頁介面操作或已在使用 Supabase）

## 2. 執行初始化與建表
先執行 `npm install` 與 `npm run setup`。

### 若選方案 A（Cloudflare + D1）：
1. 建立 D1：`npx wrangler d1 create yixuetang-quiz-db`
2. 將回傳的 `database_id` 寫入 `wrangler.toml`
3. 匯入資料表：`npx wrangler d1 execute yixuetang-quiz-db --remote --file=schema/d1-sqlite.sql`
4. 設定必要 Secret：
   - `npx wrangler secret put DEFAULT_ADMIN_PASSWORD`
5. （選填，啟用蘇格拉底 AI 引導）設定任一組 AI 金鑰 Secret：
   - `VERTEX_API_KEY`（Google Vertex AI `AQ.` 開頭）
   - 或 `GEMINI_API_KEY`（Google AI Studio `AIza` 開頭）
   - 或 `OPENAI_API_KEY` / `OPENCODE_API_KEY`
6. 部署後端 Worker：`npx wrangler deploy`，取得 Worker URL（例如 `https://yixuetang-quiz-api.xxx.workers.dev`）
7. 部署前端 Pages：`npx wrangler pages deploy public --project-name=yixuetang-quiz`，並在 Cloudflare Pages 後台設定環境變數 `API_ORIGIN` 為上述 Worker URL（讓 `functions/api/[[path]].js` 轉發 `/api/*`）。

### 若選方案 B（Netlify + Supabase）：
1. 請老師在 Supabase 建立專案，並於 **SQL Editor** 執行 `schema/supabase-postgres.sql` 全部內容。
2. 取得 Supabase **Transaction / Session Pooler** 連線字串（`postgresql://...`）。
3. 確認 `netlify.toml` 已從 `netlify.toml.example` 複製（內含 `/api/*` 轉送至 `/.netlify/functions/api/:splat`）。
4. 在 Netlify Site Settings → Environment variables 設定：
   - `SUPABASE_DB_URL`
   - `DEFAULT_ADMIN_PASSWORD`
   - `SCHOOL_YEAR`（例如 `115`）
   - （選填）`GEMINI_API_KEY` / `VERTEX_API_KEY` / `OPENAI_API_KEY`
5. 執行 `npx netlify deploy --prod`（或連結 GitHub 自動部署）。

## 3. 驗證部署與建立第一位管理員
1. 呼叫 `GET <SITE_URL>/api/health`，確認回傳 `{"ok":true,"db":true,...}`。
2. 呼叫 `POST <SITE_URL>/api/quiz` 建立第一位學年代表帳號（僅在資料庫尚無學年代表時有效）：
   ```json
   {
     "fn": "bootstrapAdmin",
     "args": [{ "username": "admin", "name": "系統管理員", "password": "<你的密碼>" }]
   }
   ```
3. 提醒老師使用 `admin` 登入前端頁面後，即可上傳 `samples/students-sample.csv` 與 `samples/quiz-math-sample.csv` 進行開箱測試。

## 4. 注意事項（給 AI 代理）
- 絕對不要將真實密碼、`.env`、`wrangler.toml` 內的金鑰或學生個人資料提交到公開 GitHub repo。
- 若需修改資料庫邏輯，所有 SQL 必須維持 **SQLite + PostgreSQL 相容語法**（避免使用 `INSERT OR REPLACE` 或 `datetime('now')`，改用 `INSERT ... ON CONFLICT DO UPDATE` 與 JS 參數化時間）。
