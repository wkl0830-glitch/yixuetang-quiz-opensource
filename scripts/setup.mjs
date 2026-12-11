import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const rl = readline.createInterface({ input, output });

async function ask(question, defaultVal = "") {
  const suffix = defaultVal ? ` [${defaultVal}]` : "";
  const ans = (await rl.question(`${question}${suffix}: `)).trim();
  return ans || defaultVal;
}

async function main() {
  console.log("\n=== 益學堂開源題庫系統 初始化精靈 ===\n");
  const platform = await ask("請選擇部署平台 (1: Cloudflare + D1, 2: Netlify + Supabase)", "1");
  const schoolName = await ask("請輸入學校/題庫名稱", "益學堂題庫系統");
  const schoolYear = await ask("請輸入目前學年度", "115");

  const configJs = `window.APP_CONFIG = {\n  schoolName: ${JSON.stringify(schoolName)},\n  apiBase: "",\n};\n`;
  fs.writeFileSync(path.resolve("public/config.js"), configJs, "utf8");
  console.log("✔ 已產生 public/config.js");

  if (platform === "1") {
    const dbName = await ask("Cloudflare D1 資料庫名稱", "yixuetang-quiz-db");
    const dbId = await ask("Cloudflare D1 database_id（若尚未建立可先留空稍後填）", "請填入你的_D1_DATABASE_ID");
    const wranglerToml = [
      `name = "yixuetang-quiz-api"`,
      `main = "src/adapters/cloudflare.js"`,
      `compatibility_date = "2026-09-20"`,
      `workers_dev = true`,
      ``,
      `[[d1_databases]]`,
      `binding = "DB"`,
      `database_name = ${JSON.stringify(dbName)}`,
      `database_id = ${JSON.stringify(dbId)}`,
      ``,
    ].join("\n");
    fs.writeFileSync(path.resolve("wrangler.toml"), wranglerToml, "utf8");
    console.log("✔ 已產生 wrangler.toml");
    console.log("\n下一步（Cloudflare）：");
    console.log("1. npx wrangler d1 execute " + dbName + " --remote --file=schema/d1-sqlite.sql");
    console.log("2. npx wrangler secret put DEFAULT_ADMIN_PASSWORD");
    console.log("3. （選填 AI）npx wrangler secret put GEMINI_API_KEY  （或 VERTEX_API_KEY / OPENAI_API_KEY）");
    console.log("4. npm run deploy:cf");
  } else {
    if (!fs.existsSync(path.resolve("netlify.toml")) && fs.existsSync(path.resolve("netlify.toml.example"))) {
      fs.copyFileSync(path.resolve("netlify.toml.example"), path.resolve("netlify.toml"));
      console.log("✔ 已產生 netlify.toml");
    }
    const dbUrl = await ask("Supabase Postgres 連線字串 (SUPABASE_DB_URL)", "");
    const adminPass = await ask("初始學年代表密碼 (DEFAULT_ADMIN_PASSWORD)", "admin1234");
    const envLines = [
      `SUPABASE_DB_URL=${dbUrl}`,
      `SCHOOL_YEAR=${schoolYear}`,
      `DEFAULT_ADMIN_PASSWORD=${adminPass}`,
      `ALLOWED_ORIGINS=*`,
      `DAILY_BUDGET_USD=1.5`,
    ];
    fs.writeFileSync(path.resolve(".env"), envLines.join("\n") + "\n", "utf8");
    console.log("✔ 已產生 .env（請同步設定到 Netlify Site Environment Variables）");
    console.log("\n下一步（Netlify + Supabase）：");
    console.log("1. 到 Supabase SQL Editor 執行 schema/supabase-postgres.sql");
    console.log("2. 將 .env 裡的環境變數設定到 Netlify Site Settings -> Environment variables");
    console.log("3. npm run deploy:netlify");
  }

  rl.close();
}

main().catch((err) => {
  console.error(err);
  rl.close();
  process.exit(1);
});
