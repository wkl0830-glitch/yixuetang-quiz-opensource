// Cloudflare Pages Function：將同網域 /api/* 請求轉發至後端 Worker（env.API_ORIGIN）
export async function onRequest(context) {
  const origin = String(context.env?.API_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {
    return Response.json(
      { ok: false, error: "請於 Cloudflare Pages 環境變數設定 API_ORIGIN（後端 Worker 網址）" },
      { status: 500 }
    );
  }
  const url = new URL(context.request.url);
  const targetUrl = `${origin}${url.pathname}${url.search}`;
  return fetch(targetUrl, context.request);
}
