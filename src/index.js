const UPSTREAM_API = "http://78-154-103-7.sslip.io:16669";

function hopSafeHeaders(request) {
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("cf-connecting-ip");
  headers.delete("cf-ray");
  return headers;
}

async function proxyToBackend(request, url) {
  const target = `${UPSTREAM_API}${url.pathname}${url.search}`;
  const init = {
    method: request.method,
    headers: hopSafeHeaders(request),
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    redirect: "manual",
  };
  const upstreamRes = await fetch(target, init);

  const resHeaders = new Headers(upstreamRes.headers);
  // Ensure Set-Cookie arrays are preserved across Worker responses
  if (typeof upstreamRes.headers.getSetCookie === "function") {
    resHeaders.delete("set-cookie");
    for (const cookie of upstreamRes.headers.getSetCookie()) {
      resHeaders.append("set-cookie", cookie);
    }
  }
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/media") {
      return Response.json({ video: "video_1.mp4", videos: ["video_1.mp4"] });
    }

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        mode: "edge-ui-option-a",
        has_gemini_key: Boolean(env.GEMINI_API_KEY),
        gemini_model: env.GEMINI_MODEL || "gemini-2.5-flash",
      });
    }

    if (url.pathname === "/api/ai" && request.method === "POST") {
      if (!env.GEMINI_API_KEY) {
        return Response.json(
          { reply: "Server GEMINI_API_KEY secret not set in Cloudflare Worker.", route_code: null },
          { status: 503 }
        );
      }
      const body = await request.json().catch(() => ({}));
      const prompt = String(body.prompt || "").trim();
      const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      const reply =
        data?.candidates?.[0]?.content?.parts?.[0]?.text ||
        data?.error?.message ||
        "No reply from Gemini.";
      return Response.json({ prompt, reply, route_code: null });
    }

    if (url.pathname.startsWith("/api/")) {
      return proxyToBackend(request, url);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("ASSETS binding missing", { status: 500 });
  },
};
