import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const rl = readline.createInterface({ input, output });

function runWrangler(args, { inputText, inherit = false } = {}) {
  const localWrangler = path.resolve("node_modules/wrangler/bin/wrangler.js");
  const hasLocal = fs.existsSync(localWrangler);
  const cmd = hasLocal ? process.execPath : "npx";
  const cmdArgs = hasLocal ? [localWrangler, ...args] : ["wrangler", ...args];
  const res = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    shell: !hasLocal && process.platform === "win32",
    input: inputText,
    stdio: inherit ? "inherit" : "pipe",
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

async function ensureWranglerLogin() {
  console.log("\n⏳ 正在檢查 Cloudflare 登入狀態...");
  const check = runWrangler(["whoami"]);
  if (check.ok && !/not authenticated/i.test(check.stdout)) {
    const accountMatch = check.stdout.match(/associated with the email\s+([^\s.]+@[^\s.]+(?:\.[^\s.]+)+)/i);
    const emailLabel = accountMatch ? `（${accountMatch[1]}）` : "";
    console.log(`✔ 偵測到目前已登入 Cloudflare${emailLabel}`);
    const choice = await choose("是否要使用此 Cloudflare 帳號繼續安裝？", [
      `是，使用目前帳號${emailLabel}`,
      "否，登出並切換另一個 Cloudflare 帳號",
    ], 1);
    if (choice === 1) return true;
    console.log("⏳ 正在登出目前帳號...");
    runWrangler(["logout"]);
  }
  console.log("👉 即將開啟瀏覽器進行 Cloudflare 授權登入（請登入您要安裝的帳號）...");
  const login = runWrangler(["login"], { inherit: true });
  return login.ok;
}

function ensureD1Database(dbName) {
  const list = runWrangler(["d1", "list", "--json"]);
  if (list.ok) {
    try {
      const items = JSON.parse(list.stdout);
      const found = Array.isArray(items) && items.find((d) => d.name === dbName);
      if (found?.uuid) {
        console.log(`✔ 找到既有 D1 資料庫「${dbName}」(${found.uuid})`);
        return found.uuid;
      }
    } catch {
      // ignore JSON parse errors and fall back to create
    }
  }
  console.log(`⏳ 正在建立 D1 資料庫「${dbName}」...`);
  const created = runWrangler(["d1", "create", dbName]);
  const combined = `${created.stdout}\n${created.stderr}`;
  const idMatch =
    combined.match(/database_id\s*=\s*"([0-9a-f-]+)"/i) ||
    combined.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (created.ok && idMatch?.[1]) {
    console.log(`✔ 已建立 D1 資料庫「${dbName}」(${idMatch[1]})`);
    return idMatch[1];
  }
  console.log("⚠️  無法自動建立或解析 D1 database_id：", combined.trim());
  return "";
}

async function ask(question, defaultVal = "") {
  const suffix = defaultVal ? ` [${defaultVal}]` : "";
  const ans = (await rl.question(`${question}${suffix}: `)).trim();
  return ans || defaultVal;
}

async function choose(title, options, defaultIndex = 1) {
  console.log(`\n${title}`);
  options.forEach((opt, i) => console.log(`  [${i + 1}] ${opt}`));
  while (true) {
    const raw = await ask(`請輸入選項編號 (1-${options.length})`, String(defaultIndex));
    const idx = Number(raw);
    if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) {
      return idx;
    }
    console.log(`⚠️  請輸入 1 到 ${options.length} 之間的數字。`);
  }
}

async function waitEnter(msg) {
  await rl.question(`\n👉 ${msg}（完成後請按 Enter 繼續）`);
}

function openBrowser(url) {
  if (!url) return;
  if (process.platform === "win32") {
    spawnSync("cmd", ["/c", "start", "", url], { stdio: "ignore" });
  } else if (process.platform === "darwin") {
    spawnSync("open", [url], { stdio: "ignore" });
  } else {
    spawnSync("xdg-open", [url], { stdio: "ignore" });
  }
}

async function verifyAndBootstrap(adminPass, exampleUrl, detectedUrl = "") {
  const siteUrl = (await ask(`請輸入您的網站網址（例如 ${exampleUrl}，若略過請直接按 Enter）`, detectedUrl)).replace(/\/+$/, "");
  if (!siteUrl) return { siteUrl: "", bootstrapped: false };

  let healthJson = null;
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`⏳ 正在檢查 ${siteUrl}/api/health（第 ${attempt}/${maxAttempts} 次）...`);
      const h = await fetch(`${siteUrl}/api/health`);
      healthJson = await h.json();
      console.log("✔ 健康檢查結果：", healthJson);
      break;
    } catch (e) {
      if (attempt < maxAttempts) {
        console.log("⏳ 新帳號的 HTTPS (SSL) 憑證可能仍在簽發中，8 秒後自動重試...");
        await new Promise((r) => setTimeout(r, 8000));
      } else {
        console.log("⚠️  自動檢查尚未通過（若為剛註冊的 Cloudflare 新帳號，請先確認信箱已點擊驗證信，並稍候幾分鐘再開啟網址）：", e.message);
        return { siteUrl, bootstrapped: false };
      }
    }
  }

  let bootstrapped = false;
  try {
    const doBoot = await choose("是否要現在自動建立第一位管理員帳號 (admin)？", ["是，立即建立", "否，稍後自行建立"], 1);
    if (doBoot === 1) {
      const b = await fetch(`${siteUrl}/api/quiz`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fn: "bootstrapAdmin",
          args: [{ username: "admin", name: "系統管理員", password: adminPass }],
        }),
      });
      const bj = await b.json();
      console.log("✔ bootstrapAdmin 回應：", bj);
      bootstrapped = Boolean(bj?.ok);
    }
  } catch (e) {
    console.log("⚠️  建立管理員帳號失敗：", e.message);
  }
  return { siteUrl, bootstrapped };
}

async function main() {
  console.log("\n==========================================");
  console.log("   益學堂開源題庫系統 — 逐步引導安裝精靈   ");
  console.log("==========================================");

  // 第 1 關：部署平台
  const platform = await choose("【第 1 關】請問您要部署到哪一個免費雲端平台？", [
    "Cloudflare Workers + Pages + D1（預設推薦：極低延遲、免費額度高）",
    "Netlify + Supabase（全網頁後台管理、免指令建表）",
  ], 1);

  // 第 2 關：學校與學年度設定
  console.log("\n【第 2 關】設定學校名稱與學年度");
  const schoolName = await ask("請輸入學校或題庫顯示名稱", "益學堂題庫系統");
  const schoolYear = await ask("請輸入目前學年度", "115");

  const configJs = `window.APP_CONFIG = {\n  schoolName: ${JSON.stringify(schoolName)},\n  apiBase: "",\n};\n`;
  fs.writeFileSync(path.resolve("public/config.js"), configJs, "utf8");
  console.log("✔ 已更新 public/config.js");

  // 第 3 關：初始管理員密碼
  console.log("\n【第 3 關】設定第一位管理員（學年代表）初始密碼");
  let adminPass = "";
  while (adminPass.length < 4) {
    adminPass = await ask("請輸入管理員密碼（至少 4 碼）", "admin1234");
    if (adminPass.length < 4) console.log("⚠️  密碼長度至少需要 4 碼，請重新輸入。");
  }

  // 第 4 關：AI 蘇格拉底引導金鑰（選配）
  const aiChoice = await choose("【第 4 關】是否啟用「錯題本蘇格拉底 AI 引導」？（可隨時日後補設）", [
    "Google AI Studio（AIza... 開頭）-> GEMINI_API_KEY",
    "Google Vertex AI Express Mode（AQ.... 開頭）-> VERTEX_API_KEY",
    "OpenAI / OpenCode 相容金鑰 -> OPENAI_API_KEY",
    "暫時不啟用 AI（題庫、測驗、錯題本、即時評量皆可正常使用）",
  ], 4);

  let aiEnvName = "";
  let aiEnvValue = "";
  if (aiChoice === 1) {
    aiEnvName = "GEMINI_API_KEY";
    aiEnvValue = await ask("請貼上 Google AI Studio 金鑰 (AIza...)");
  } else if (aiChoice === 2) {
    aiEnvName = "VERTEX_API_KEY";
    aiEnvValue = await ask("請貼上 Vertex AI Express 金鑰 (AQ....)");
  } else if (aiChoice === 3) {
    aiEnvName = "OPENAI_API_KEY";
    aiEnvValue = await ask("請貼上 OpenAI / OpenCode 金鑰");
  }

  let verifyResult = { siteUrl: "", bootstrapped: false };
  // 第 5 關：依平台引導建表與部署
  if (platform === 1) {
    console.log("\n【第 5 關】全自動設定 Cloudflare Workers + D1（含靜態網頁託管）");
    console.log("💡 網址命名小提示：最終網址會是 https://<名稱>.<您的Cloudflare子網域>.workers.dev");
    console.log("   若子網域出現個人帳號（如 xxx-123），部署後可隨時到 Cloudflare 後台 → Workers & Pages → 右側「Subdomain → Change」改成學校英文簡稱（如 rdes）！");
    let workerName = "";
    while (!/^[a-z0-9][a-z0-9-]{1,50}$/.test(workerName)) {
      workerName = await ask("請輸入網站名稱前綴（建議用學校英文簡稱，如 rdes-quiz，僅限小寫英文、數字與 -）", "yixuetang-quiz");
      if (!/^[a-z0-9][a-z0-9-]{1,50}$/.test(workerName)) {
        console.log("⚠️  名稱僅限小寫英文、數字與連字號 (-)，請重新輸入。");
      }
    }
    const dbName = await ask("Cloudflare D1 資料庫名稱", "yixuetang-quiz-db");

    const loggedIn = await ensureWranglerLogin();
    let dbId = loggedIn ? ensureD1Database(dbName) : "";
    if (!dbId) {
      dbId = await ask("請手動輸入 Cloudflare D1 database_id（可執行 npx wrangler d1 create " + dbName + " 取得）", "請填入你的_D1_DATABASE_ID");
    }

    const wranglerToml = [
      `name = ${JSON.stringify(workerName)}`,
      `main = "src/adapters/cloudflare.js"`,
      `compatibility_date = "2026-09-20"`,
      `workers_dev = true`,
      ``,
      `[assets]`,
      `directory = "./public"`,
      `binding = "ASSETS"`,
      `run_worker_first = ["/api/*"]`,
      ``,
      `[[d1_databases]]`,
      `binding = "DB"`,
      `database_name = ${JSON.stringify(dbName)}`,
      `database_id = ${JSON.stringify(dbId)}`,
      ``,
      `[vars]`,
      `SCHOOL_YEAR = ${JSON.stringify(schoolYear)}`,
      `ALLOWED_ORIGINS = "*"`,
      `DAILY_BUDGET_USD = "1.5"`,
      ``,
    ].join("\n");
    fs.writeFileSync(path.resolve("wrangler.toml"), wranglerToml, "utf8");
    console.log("✔ 已產生 wrangler.toml");

    const devVarsLines = [
      `SCHOOL_YEAR=${schoolYear}`,
      `DEFAULT_ADMIN_PASSWORD=${adminPass}`,
      `ALLOWED_ORIGINS=*`,
      `DAILY_BUDGET_USD=1.5`,
    ];
    if (aiEnvName && aiEnvValue) devVarsLines.push(`${aiEnvName}=${aiEnvValue}`);
    fs.writeFileSync(path.resolve(".dev.vars"), devVarsLines.join("\n") + "\n", "utf8");
    console.log("✔ 已產生本機開發用 .dev.vars（供 npm run dev 使用）");

    let deployedUrl = "";
    const autoDeploy = loggedIn && dbId && !dbId.includes("請填入")
      ? await choose("是否要現在自動執行「遠端建表 + 寫入密碼 Secret + 一鍵部署」？", ["是，全自動完成部署（推薦）", "否，我稍後自行執行指令"], 1)
      : 2;

    if (autoDeploy === 1) {
      console.log("\n⏳ 1/3 正在遠端 D1 建立資料表...");
      const execRes = runWrangler(["d1", "execute", dbName, "--remote", "--file=schema/d1-sqlite.sql", "--yes"]);
      if (execRes.ok) {
        console.log("✔ 遠端 D1 資料表建立完成");
      } else {
        console.log("⚠️  遠端建表失敗，請稍後手動執行：", `npx wrangler d1 execute ${dbName} --remote --file=schema/d1-sqlite.sql`);
        console.log(execRes.stderr || execRes.stdout);
      }

      console.log("⏳ 2/3 正在設定 DEFAULT_ADMIN_PASSWORD Secret...");
      const sec1 = runWrangler(["secret", "put", "DEFAULT_ADMIN_PASSWORD"], { inputText: adminPass });
      console.log(sec1.ok ? "✔ 已設定 DEFAULT_ADMIN_PASSWORD" : `⚠️  設定失敗：${sec1.stderr || sec1.stdout}`);

      if (aiEnvName && aiEnvValue) {
        console.log(`⏳ 正在設定 ${aiEnvName} Secret...`);
        const sec2 = runWrangler(["secret", "put", aiEnvName], { inputText: aiEnvValue });
        console.log(sec2.ok ? `✔ 已設定 ${aiEnvName}` : `⚠️  設定失敗：${sec2.stderr || sec2.stdout}`);
      }

      console.log("⏳ 3/3 正在部署到 Cloudflare Workers（前後端合一）...");
      const dep = runWrangler(["deploy"]);
      const depOut = `${dep.stdout}\n${dep.stderr}`;
      const urlMatch = depOut.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
      if (dep.ok && urlMatch?.[0]) {
        deployedUrl = urlMatch[0];
        console.log(`✔ 部署成功！網站網址：${deployedUrl}`);
      } else if (dep.ok) {
        console.log("✔ 部署成功！\n" + dep.stdout);
      } else {
        console.log("⚠️  部署失敗：\n" + depOut);
      }

      verifyResult = await verifyAndBootstrap(adminPass, "https://yixuetang-quiz-api.xxx.workers.dev", deployedUrl);
    } else {
      console.log("\n📋 請依序執行以下指令完成建表與部署：");
      console.log(`   1. npx wrangler d1 execute ${dbName} --remote --file=schema/d1-sqlite.sql`);
      console.log(`   2. npx wrangler secret put DEFAULT_ADMIN_PASSWORD`);
      if (aiEnvName) console.log(`   3. npx wrangler secret put ${aiEnvName}`);
      console.log(`   4. npm run deploy`);

      await waitEnter("完成上述指令部署後");
      verifyResult = await verifyAndBootstrap(adminPass, "https://yixuetang-quiz-api.xxx.workers.dev");
    }
  } else {
    console.log("\n【第 5 關】設定 Supabase 與 Netlify");
    if (!fs.existsSync(path.resolve("netlify.toml")) && fs.existsSync(path.resolve("netlify.toml.example"))) {
      fs.copyFileSync(path.resolve("netlify.toml.example"), path.resolve("netlify.toml"));
    }

    await waitEnter("請先到 Supabase Dashboard -> SQL Editor，貼入 schema/supabase-postgres.sql 並點 Run 建表");

    let dbUrl = "";
    while (!dbUrl.startsWith("postgres")) {
      dbUrl = await ask("請貼上 Supabase Connect -> Pooler 連線字串 (postgresql://...)");
      if (!dbUrl.startsWith("postgres")) {
        console.log("⚠️  連線字串應以 postgresql:// 或 postgres:// 開頭，請確認後再貼上。");
      }
    }

    const envLines = [
      `SUPABASE_DB_URL=${dbUrl}`,
      `SCHOOL_YEAR=${schoolYear}`,
      `DEFAULT_ADMIN_PASSWORD=${adminPass}`,
      `ALLOWED_ORIGINS=*`,
      `DAILY_BUDGET_USD=1.5`,
    ];
    if (aiEnvName && aiEnvValue) envLines.push(`${aiEnvName}=${aiEnvValue}`);
    fs.writeFileSync(path.resolve(".env"), envLines.join("\n") + "\n", "utf8");
    console.log("✔ 已產生本機 .env");

    console.log("\n📋 請到 Netlify 後台（Site configuration -> Environment variables）新增以下環境變數：");
    console.log(`   - SUPABASE_DB_URL = ${dbUrl}`);
    console.log(`   - DEFAULT_ADMIN_PASSWORD = ${adminPass}`);
    console.log(`   - SCHOOL_YEAR = ${schoolYear}`);
    if (aiEnvName && aiEnvValue) console.log(`   - ${aiEnvName} = ${aiEnvValue}`);

    await waitEnter("完成 Netlify 環境變數設定與部署（或執行 npm run deploy:netlify）後");
    verifyResult = await verifyAndBootstrap(adminPass, "https://xxx.netlify.app");
  }

  console.log("\n==========================================");
  console.log("🎉 設定精靈完成！您的開箱資訊如下：");
  if (verifyResult.siteUrl) console.log(`   🌐 網站網址：${verifyResult.siteUrl}`);
  console.log(`   👤 管理員帳號：admin`);
  console.log(`   🔑 管理員密碼：${adminPass}`);
  if (verifyResult.siteUrl && !verifyResult.bootstrapped) {
    console.log("   ⚠️  提醒：尚未完成自動建立 admin，請待網址可開啟後再補執行 bootstrapAdmin。");
  }
  console.log("   📂 登入後可匯入 samples/students-sample.csv 與 samples/quiz-idioms-sample.csv");
  console.log("==========================================\n");

  if (verifyResult.siteUrl) {
    const openNow = await choose("是否要現在用瀏覽器開啟題庫網站？", ["是，立即開啟", "否，稍後自行開啟"], 1);
    if (openNow === 1) openBrowser(verifyResult.siteUrl);
  }
  rl.close();
}

main().catch((err) => {
  console.error(err);
  rl.close();
  process.exit(1);
});
