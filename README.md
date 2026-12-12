# 益學堂開源題庫系統（Yixuetang Quiz Open-Source）

一套專為國中小老師設計、可跨學年使用的線上題庫與教學診斷系統，支援 **Cloudflare (Workers + D1)** 與 **Netlify (Functions + Supabase)** 雙雲端部署，並可搭配 **ChatGPT / Claude / OpenCode / Antigravity** 等 AI 代理協助架設。

## 核心特色
- **線上練習與正式測驗**：支援題目洗牌、閱讀測驗文本、計分與榮譽星獎勵。
- **個人錯題本（消滅錯題機制）**：自動收集錯題，連續不同天答對兩次即可消滅錯題。
- **課堂即時評量**：教師可發起全班同步作答、大螢幕即時進度卡片與作答率統計。
- **蘇格拉底 AI 引導（選配）**：支援 `VERTEX_API_KEY`（`AQ.`）、`GEMINI_API_KEY`（`AIza`）、`OPENAI_API_KEY`、`OPENCODE_API_KEY`，內建每日預算熔斷與單人防刷限流。
- **跨學年運作**：支援學年度欄位、`bootstrapAdmin` 初始管理員建立、`importUsersBatch` 批次匯入名單與 `rolloverSchoolYear` 跨學年升級／畢業生封存。

---

## 快速開始（免開終端機，雙擊一鍵安裝）

1. 先確認電腦已安裝 [Node.js（LTS 版）](https://nodejs.org/)，並準備一個免費的 [Cloudflare 帳號](https://dash.cloudflare.com/)。
2. 點右上角綠色 **Code → Download ZIP** 下載並解壓縮（或 `git clone`）。
3. **Windows 老師**：直接滑鼠雙擊資料夾內的 **`安裝益學堂.bat`**（完全不用開 PowerShell）。
   **Mac 老師**：雙擊 **`安裝益學堂.command`**（若無法開啟，請在終端機執行 `chmod +x 安裝益學堂.command` 後再雙擊）。
4. 跟著中文選單按 Enter、在瀏覽器點「Allow」登入 Cloudflare，精靈就會自動建資料庫、建表並部署完成！

> 進階使用者也可直接交給 AI 代理（跟 AI 說：**「請依照這個專案的 `AGENTS.md` 幫我架設並部署。」**），或在終端機執行 `npm install && npm run setup`。

---

## 兩大免費部署方案比較

| 項目 | 方案 A：Cloudflare + D1（預設推薦） | 方案 B：Netlify + Supabase（備選） |
| :--- | :--- | :--- |
| 前端託管 | Cloudflare Workers Static Assets | Netlify |
| 後端執行 | Cloudflare Workers（前後端同網域合一） | Netlify Functions |
| 資料庫 | Cloudflare D1 (SQLite) | Supabase (PostgreSQL) |
| 建表腳本 | `schema/d1-sqlite.sql` | `schema/supabase-postgres.sql` |
| 開發／部署指令 | `npm run dev` / `npm run deploy` | `npm run dev:netlify` / `npm run deploy:netlify` |
| 適合對象 | 預設環境、`npm run setup` 全自動一鍵部署 | 習慣網頁後台操作、想直接看資料表 |

---

## 示範資料
- `samples/students-sample.csv`：10 筆示範帳號（含管理員、教師與學生）。
- `samples/quiz-idioms-sample.csv`：20 題國小成語示範題庫。
- `samples/quiz-math-sample.csv`：5 題國小數學示範題庫。

## 授權
MIT License — 歡迎各校自由使用、改作與分享。
