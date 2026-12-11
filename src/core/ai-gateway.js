// AI 統一安全閘道：自動偵測並支援 Vertex AI (AQ.) / Google AI Studio (AIza) / OpenAI / OpenCode Zen
// 含白名單路由 + Token/視窗/圖片防呆 + 每日預算熔斷 + 單人防刷限流

export const VERTEX_API_BASE = "https://aiplatform.googleapis.com/v1/publishers/google/models";
export const GEMINI_OPENAI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
export const ZEN_API_URL = "https://opencode.ai/zen/v1/chat/completions";
export const OPENAI_DEFAULT_URL = "https://api.openai.com/v1/chat/completions";

export const ALLOWED_MODELS = Object.freeze([
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gpt-4o-mini",
]);

const MODEL_RATES = Object.freeze({
  "gemini-3.5-flash-lite": { inPer1M: 0.30, outPer1M: 2.50 },
  "gemini-3.8-flash": { inPer1M: 1.50, outPer1M: 7.50 },
  "gemini-2.5-flash-lite": { inPer1M: 0.10, outPer1M: 0.40 },
  "gemini-2.5-flash": { inPer1M: 0.30, outPer1M: 2.50 },
  "gpt-4o-mini": { inPer1M: 0.15, outPer1M: 0.60 },
});

const MAX_OUTPUT_TOKENS = 2048;
const MAX_HISTORY_MESSAGES = 10;
const MAX_IMAGE_BASE64_BYTES = 300 * 1024;
const RATE_LIMIT_PER_MIN = 12;
const RATE_LIMIT_PER_DAY = 60;

function twDate(offsetMs = 0) {
  return new Date(Date.now() + 8 * 3600 * 1000 + offsetMs);
}

function fmtTwDateTime(d) {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function hasAiConfigured(env) {
  return Boolean(
    String(env?.VERTEX_API_KEY || "").trim() ||
    String(env?.GEMINI_API_KEY || "").trim() ||
    String(env?.OPENCODE_API_KEY || "").trim() ||
    String(env?.OPENAI_API_KEY || "").trim()
  );
}

export function selectZenModel({ action, has_image, is_geometry, provider = "vertex" }) {
  const heavy = has_image === true || action === "generate_similar_problem" || is_geometry === true;
  if (provider === "openai") {
    return "gpt-4o-mini";
  }
  if (provider === "gemini_studio") {
    return heavy ? "gemini-2.5-flash" : "gemini-2.5-flash-lite";
  }
  return heavy ? "gemini-3.8-flash" : "gemini-3.5-flash-lite";
}

function assertImageSize(imageBase64, messages) {
  if (imageBase64 && String(imageBase64).length > MAX_IMAGE_BASE64_BYTES) {
    throw httpError(413, "圖片檔案過大（超過 300 KB），請壓縮後再重新上傳！");
  }
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (Array.isArray(m?.content)) {
        for (const part of m.content) {
          const url = part?.image_url?.url || "";
          if (url.length > MAX_IMAGE_BASE64_BYTES) {
            throw httpError(413, "圖片檔案過大（超過 300 KB），請壓縮後再重新上傳！");
          }
        }
      }
    }
  }
}

function buildSlidingMessages(systemPrompt, messages, imageBase64) {
  const sysMsg = {
    role: "system",
    content: String(systemPrompt || "你是一位親切的國小老師，請使用繁體中文回答。"),
  };

  const rawConv = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"));
  const conv = rawConv.length > MAX_HISTORY_MESSAGES
    ? [rawConv[0], ...rawConv.slice(-(MAX_HISTORY_MESSAGES - 1))]
    : rawConv;

  if (imageBase64 && conv.length > 0) {
    const lastIdx = conv.length - 1;
    const last = conv[lastIdx];
    const dataUrl = String(imageBase64).startsWith("data:")
      ? String(imageBase64)
      : `data:image/jpeg;base64,${imageBase64}`;
    if (last.role === "user" && typeof last.content === "string") {
      conv[lastIdx] = {
        role: "user",
        content: [
          { type: "text", text: last.content },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      };
    }
  }

  return [sysMsg, ...conv];
}

function calculateCostUsd(model, promptTokens, completionTokens) {
  const rate = MODEL_RATES[model] || MODEL_RATES["gemini-3.5-flash-lite"];
  return (promptTokens * rate.inPer1M + completionTokens * rate.outPer1M) / 1_000_000;
}

export function extractJsonObj(text) {
  const s = String(text || "").trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("AI 回傳格式無法解析，請再試一次");
  }
  return JSON.parse(s.slice(start, end + 1));
}

function parseBase64DataUrl(url) {
  const s = String(url || "").trim();
  const match = /^data:([^;]+);base64,(.+)$/s.exec(s);
  if (match) {
    return { mimeType: match[1], data: match[2] };
  }
  return { mimeType: "image/jpeg", data: s };
}

function toVertexPayload(finalMessages, { temperature, expectJson }) {
  const sysMsg = finalMessages.find((m) => m.role === "system");
  const contents = finalMessages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => {
      const role = m.role === "assistant" ? "model" : "user";
      if (typeof m.content === "string") {
        return { role, parts: [{ text: m.content }] };
      }
      const parts = [];
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === "text" && part.text) {
            parts.push({ text: String(part.text) });
          } else if (part?.type === "image_url" && part?.image_url?.url) {
            const { mimeType, data } = parseBase64DataUrl(part.image_url.url);
            parts.push({ inlineData: { mimeType, data } });
          }
        }
      }
      return { role, parts };
    });

  const generationConfig = {
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    temperature,
  };
  if (expectJson) {
    generationConfig.responseMimeType = "application/json";
  }

  return {
    systemInstruction: { parts: [{ text: String(sysMsg?.content || "") }] },
    contents,
    generationConfig,
  };
}

async function callVertexExpress({ apiKey, selectedModel, finalMessages, temperature, expectJson }) {
  const url = `${VERTEX_API_BASE}/${encodeURIComponent(selectedModel)}:generateContent`;
  const payload = toVertexPayload(finalMessages, { temperature, expectJson });
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw httpError(res.status >= 500 ? 502 : res.status, `Vertex AI 暫時無法回應（${res.status}）：${errText.slice(0, 120)}`);
  }

  const j = await res.json();
  const parts = j?.candidates?.[0]?.content?.parts || [];
  const content = parts
    .filter((p) => !p?.thought && typeof p?.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();

  if (!content) throw httpError(502, "Vertex AI 未回傳有效內容");

  const promptTokens = Number(j?.usageMetadata?.promptTokenCount || 0);
  const completionTokens =
    Number(j?.usageMetadata?.candidatesTokenCount || 0) +
    Number(j?.usageMetadata?.thoughtsTokenCount || 0);

  return { content, promptTokens, completionTokens };
}

async function callOpenAICompatible({ endpoint, apiKey, selectedModel, finalMessages, temperature, expectJson, label }) {
  const payload = {
    model: selectedModel,
    messages: finalMessages,
    max_tokens: MAX_OUTPUT_TOKENS,
    temperature,
  };
  if (expectJson) {
    payload.response_format = { type: "json_object" };
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw httpError(res.status >= 500 ? 502 : res.status, `${label} 暫時無法回應（${res.status}）：${errText.slice(0, 120)}`);
  }

  const j = await res.json();
  const content = j?.choices?.[0]?.message?.content;
  if (!content) throw httpError(502, `${label} 未回傳有效內容`);

  return {
    content,
    promptTokens: Number(j?.usage?.prompt_tokens || 0),
    completionTokens: Number(j?.usage?.completion_tokens || 0),
  };
}

function buildProviderChain(env) {
  const chain = [];
  const vertexKey = String(env?.VERTEX_API_KEY || "").trim();
  const geminiKey = String(env?.GEMINI_API_KEY || "").trim();
  const opencodeKey = String(env?.OPENCODE_API_KEY || "").trim();
  const openaiKey = String(env?.OPENAI_API_KEY || "").trim();
  const openaiBase = String(env?.OPENAI_API_BASE || "").trim();

  if (vertexKey) chain.push({ provider: "vertex", apiKey: vertexKey });
  if (geminiKey) chain.push({ provider: "gemini_studio", apiKey: geminiKey, endpoint: GEMINI_OPENAI_URL, label: "Gemini AI Studio" });
  if (opencodeKey) chain.push({ provider: "opencode", apiKey: opencodeKey, endpoint: ZEN_API_URL, label: "OpenCode Zen" });
  if (openaiKey) chain.push({ provider: "openai", apiKey: openaiKey, endpoint: openaiBase || OPENAI_DEFAULT_URL, label: "OpenAI" });

  return chain;
}

export async function callZenChat({
  db,
  env,
  studentCode,
  action,
  has_image = false,
  is_geometry = false,
  systemPrompt,
  messages,
  imageBase64 = "",
  temperature = 0.5,
  expectJson = true,
}) {
  const providers = buildProviderChain(env);
  if (providers.length === 0) {
    throw httpError(503, "尚未設定 AI 金鑰（VERTEX_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY），目前僅開放題庫與錯題本功能。");
  }

  const hasImageFlag = Boolean(has_image || imageBase64);
  assertImageSize(imageBase64, messages);

  const todayStr = twDate().toISOString().slice(0, 10);
  const oneMinAgoStr = fmtTwDateTime(twDate(-60 * 1000));
  const stuCode = String(studentCode || "anonymous").trim();

  const budgetUsd = Number(env?.DAILY_BUDGET_USD) > 0 ? Number(env.DAILY_BUDGET_USD) : 1.5;
  const costRow = await db.prepare(
    "SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total_cost FROM api_usage_logs WHERE date_str=?"
  ).bind(todayStr).first();
  if (Number(costRow?.total_cost || 0) >= budgetUsd) {
    throw httpError(429, "今日全校 AI 助教算力額度已達上限，請先參考課本或舉手請教老師喔！");
  }

  const rateRow = await db.prepare(
    "SELECT " +
    "SUM(CASE WHEN date_str=? THEN 1 ELSE 0 END) AS day_cnt, " +
    "SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS min_cnt " +
    "FROM api_usage_logs WHERE student_code=? AND date_str=?"
  ).bind(todayStr, oneMinAgoStr, stuCode, todayStr).first();

  if ((rateRow?.min_cnt || 0) >= RATE_LIMIT_PER_MIN || (rateRow?.day_cnt || 0) >= RATE_LIMIT_PER_DAY) {
    throw httpError(429, "你提問的速度太快囉！先花 30 秒想想看剛剛的提示吧！");
  }

  const finalMessages = buildSlidingMessages(systemPrompt, messages, imageBase64);
  let lastErr = null;
  let aiRes = null;
  let usedModel = "";

  for (const item of providers) {
    const selectedModel = selectZenModel({
      action,
      has_image: hasImageFlag,
      is_geometry: Boolean(is_geometry),
      provider: item.provider,
    });
    if (!ALLOWED_MODELS.includes(selectedModel)) {
      throw httpError(400, `非法模型調用被攔截：${selectedModel}`);
    }
    try {
      if (item.provider === "vertex") {
        aiRes = await callVertexExpress({ apiKey: item.apiKey, selectedModel, finalMessages, temperature, expectJson });
      } else {
        aiRes = await callOpenAICompatible({
          endpoint: item.endpoint,
          apiKey: item.apiKey,
          selectedModel,
          finalMessages,
          temperature,
          expectJson,
          label: item.label,
        });
      }
      usedModel = selectedModel;
      break;
    } catch (err) {
      lastErr = err;
      const retryable = err?.status === 429 || err?.status === 402 || err?.status === 403 || err?.status >= 500;
      if (!retryable) throw err;
    }
  }

  if (!aiRes) throw lastErr || httpError(502, "AI 服務暫時無法使用");

  const { content, promptTokens, completionTokens } = aiRes;
  const estimatedCost = calculateCostUsd(usedModel, promptTokens, completionTokens);
  const nowStr = fmtTwDateTime(twDate());

  await db.prepare(
    "INSERT INTO api_usage_logs (date_str, student_code, model_used, prompt_tokens, completion_tokens, estimated_cost_usd, created_at) VALUES (?,?,?,?,?,?,?)"
  ).bind(todayStr, stuCode, usedModel, promptTokens, completionTokens, estimatedCost, nowStr).run();

  return {
    model: usedModel,
    content,
    data: expectJson ? extractJsonObj(content) : null,
    usage: { promptTokens, completionTokens, estimatedCost },
  };
}
