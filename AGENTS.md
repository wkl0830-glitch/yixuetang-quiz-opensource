# AGENTS.md — AI 代理「逐步互動式」架設指南

當使用者（老師）請你協助架設「益學堂開源題庫系統」時，**嚴格禁止一次列出全部步驟或長篇指令**。
你必須採用 **「一問一答、每次只給 1 個步驟與編號選項」** 的方式引導，確認使用者完成並回覆後，才進入下一關。

---

## 互動規則（AI 代理必讀）
1. 每次回覆**只處理當前關卡**，並用 `[1] [2] [3]` 條列明確選項讓使用者直接選號回覆。
2. 遇到需要使用者到網頁後台操作（如 Supabase SQL Editor、Netlify 環境變數）時，明確告訴他「點哪裡 → 貼什麼 → 完成後請回覆 `ok`」。
3. 絕不把真實密碼、金鑰、`.env`、`wrangler.toml`、`.dev.vars` 提交到公開 GitHub。
4. 未來若修改資料庫查詢，必須維持 SQLite + PostgreSQL 相容語法（不可用 `INSERT OR REPLACE`、`datetime('now')`、`rowid`；`ON CONFLICT DO UPDATE` 需加表名如 `quiz_wrong_book.wrong_count`）。
5. **Windows 環境防呆**：若在 PowerShell 遇到 `npm.ps1` 被封鎖，改用 `npm.cmd` 或直接以 `node node_modules/wrangler/bin/wrangler.js` 執行；呼叫 `bootstrapAdmin` 等含中文字串的 API 時，請用 Node `fetch`（UTF-8），勿直接用 PowerShell 5.1 `Invoke-RestMethod` 傳中文以免亂碼（`?????`）。
6. **Cloudflare 帳號核對**：執行 `wrangler whoami` 後，務必向使用者報出目前登入的 Email 並確認是否正確（若需切換帳號先執行 `wrangler logout`）。
7. **新帳號 SSL 延遲**：全新 Cloudflare 帳號首次部署 `*.workers.dev` 時，SSL 憑證可能需要數分鐘簽發；若 `/api/health` 暫時出現 SSL 錯誤，先請使用者確認已點擊 Cloudflare Email 驗證信並稍候重試。

---

## 專案架構速覽（開發與維護參考）
- `public/`：純靜態前端（`index.html`、`classroom.html`、`wrong-book.html`、`ai-tutor.js`、`config.js`），直接呼叫同網域 `/api/quiz`。
- `src/core/router.js`：API 路由（`/api/health`、`/api/quiz`）與 CORS 處理。
- `src/core/quiz.js`：題庫、測驗、錯題本、帳號與學年升級核心邏輯。
- `src/core/db-adapter.js`：D1 (SQLite) 與 Supabase (PostgreSQL) 共用資料庫轉接層。
- `src/core/ai-gateway.js`：蘇格拉底 AI 閘道（預算熔斷、限流、多模型路由）。
- `src/adapters/cloudflare.js`：Cloudflare Worker 進入點（含 `[assets]` 靜態託管與 D1 綁定）。
- `scripts/setup.mjs`：互動式一鍵安裝精靈（Windows 可直接雙擊 `安裝益學堂.bat`）。

---

## 關卡流程（依序一關一關帶使用者走）

### 第 1 關：選擇部署平台
詢問使用者：
> 請問您要將題庫系統架設在哪一個免費平台？
> 1. **Cloudflare Workers + D1**（預設推薦：單一 Worker 前後端合一、免設定 `API_ORIGIN`、極低延遲）
> 2. **Netlify + Supabase**（備選：全網頁操作，不熟終端機也能完成）

---

### 第 2 關：建立資料庫與匯入資料表
- **若第 1 關選 1（Cloudflare + D1，預設）**：
  1. 確認已登入：`npx wrangler whoami`（未登入則執行 `npx wrangler login`）。
  2. 執行 `npx wrangler d1 create yixuetang-quiz-db`，將 `database_id` 填入 `wrangler.toml`（或直接執行 `npm run setup` 全自動完成）。
  3. 執行 `npx wrangler d1 execute yixuetang-quiz-db --remote --file=schema/d1-sqlite.sql`。
- **若第 1 關選 2（Netlify + Supabase）**：
  1. 請使用者到 Supabase 建立新專案，開啟左側 **SQL Editor**，將本專案 `schema/supabase-postgres.sql` 全部內容貼入並點 **Run**。
  2. 請使用者點上方 **Connect** → 複製 **Session / Transaction Pooler** 連線字串（`postgresql://...`）。
  3. 確認這兩項都完成後再進入第 3 關。

---

### 第 3 關：設定 AI 蘇格拉底引導金鑰（選配）
詢問使用者：
> 請問您要啟用「錯題本蘇格拉底 AI 引導」嗎？請選擇您的金鑰類型：
> 1. **Google AI Studio**（`AIza...` 開頭 → 對應環境變數 `GEMINI_API_KEY`）
> 2. **Google Vertex AI Express Mode**（`AQ....` 開頭 → 對應環境變數 `VERTEX_API_KEY`）
> 3. **OpenAI / OpenCode**（`sk-...` 開頭 → 對應環境變數 `OPENAI_API_KEY` 或 `OPENCODE_API_KEY`）
> 4. **先不啟用 AI**（題庫、測驗、錯題本、即時評量皆可正常使用，之後隨時可補）

---

### 第 4 關：設定環境變數與部署
- **方案 1（Cloudflare，預設）**：
  - 提醒使用者可將 `wrangler.toml` 的 `name`（與 Cloudflare 後台 `Workers & Pages` 右側的 `Subdomain`）改成**學校英文簡稱**（如 `rdes` / `rdes-quiz`），避免 `workers.dev` 網址出現個人帳號前綴。
  - 確認 `wrangler.toml` 已包含 `[assets]`（`directory = "./public"`）與 `[vars]`（`SCHOOL_YEAR` 預設 `115`），設定 `npx wrangler secret put DEFAULT_ADMIN_PASSWORD`（與選配 AI Secret）後，執行 `npm run deploy`（即 `npx wrangler deploy`）即可同時部署前端與後端，取得 `https://...workers.dev` 網址（免額外設定 Pages 或 `API_ORIGIN`）。
- **方案 2（Netlify）**：
  引導使用者到 Netlify → Site configuration → Environment variables 填入：
  - `SUPABASE_DB_URL`（第 2 關複製的連線字串）
  - `DEFAULT_ADMIN_PASSWORD`（請使用者自訂至少 4 碼管理員密碼）
  - `SCHOOL_YEAR`（預設 `115`）
  - 依第 3 關選擇填入對應的 AI 金鑰（若有）
  - 觸發部署（或執行 `npm run deploy:netlify`）。

---

### 第 5 關：自動健檢與建立第一位管理員
1. 由你呼叫 `GET <SITE_URL>/api/health`，確認回傳 `{"ok":true,"db":true,...}`。
2. 由你（或引導使用者）呼叫 `POST <SITE_URL>/api/quiz` 建立第一位學年代表帳號：
   ```json
   {
     "fn": "bootstrapAdmin",
     "args": [{ "username": "admin", "name": "系統管理員", "password": "<第4關設定的密碼>" }]
   }
   ```
3. 請使用者打開網站網址，用 `admin` 登入，到「帳號管理」上傳 `samples/students-sample.csv`，再到「匯入題庫」上傳 `samples/quiz-idioms-sample.csv`（20 題成語示範卷）完成開箱測試。
