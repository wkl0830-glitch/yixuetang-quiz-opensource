import { handleQuiz } from "./quiz.js";
import { hasAiConfigured } from "./ai-gateway.js";

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const rawAllowed = String(env?.ALLOWED_ORIGINS || "*").trim();
  let allowOrigin = "*";
  if (rawAllowed !== "*") {
    const allowedSet = new Set(
      rawAllowed.split(",").map((s) => s.trim()).filter(Boolean)
    );
    allowOrigin = allowedSet.has(origin) ? origin : Array.from(allowedSet)[0] || "*";
  } else if (origin) {
    allowOrigin = origin;
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

export async function handleRequest(request, env, db) {
  const headers = buildCorsHeaders(request, env);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  const url = new URL(request.url);
  // 同時相容 /api/... 與 /.netlify/functions/api/... 路徑
  const pathname = url.pathname.replace(/^\/\.netlify\/functions\/api/, "/api");

  if (pathname === "/api/health" && request.method === "GET") {
    let dbOk = false;
    try {
      await db.prepare("SELECT 1 AS ok").first();
      dbOk = true;
    } catch {
      dbOk = false;
    }
    return Response.json(
      {
        ok: dbOk,
        db: dbOk,
        aiEnabled: hasAiConfigured(env),
        schoolYear: String(env?.SCHOOL_YEAR || "115"),
      },
      { headers }
    );
  }

  if (pathname === "/api/quiz" && request.method === "POST") {
    const res = await handleQuiz(request, { ...env, DB: db });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...headers,
      },
    });
  }

  return Response.json({ ok: false, error: "not found" }, { status: 404, headers });
}
