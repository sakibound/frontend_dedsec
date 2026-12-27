const DEFAULT_UPSTREAM_API = "http://78-154-103-7.sslip.io:16669";

function hopSafeHeaders(request, env) {
  const headers = new Headers(request.headers);
  // Strip hop-by-hop and spoofable auth/edge headers
  for (const name of [
    "host",
    "content-length",
    "cf-connecting-ip",
    "cf-ray",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-user",
    "x-operator",
    "x-role",
    "x-authenticated",
    "x-dedsec-worker-key",
  ]) {
    headers.delete(name);
  }

  const ip = request.headers.get("cf-connecting-ip") || "";
  if (ip) headers.set("cf-connecting-ip", ip);

  if (env.DEDSEC_WORKER_SECRET) {
    headers.set("x-dedsec-worker-key", env.DEDSEC_WORKER_SECRET);
  }
  return headers;
}

function logVisit(request, env, ctx, url, statusCode) {
  const ip = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const record = {
    ts: new Date().toISOString(),
    ip,
    country: request.cf?.country || "XX",
    asn: request.cf?.asn || "",
    method: request.method,
    path: url.pathname,
    status: statusCode,
    ua: (request.headers.get("user-agent") || "").slice(0, 200),
  };

  // Shows in Cloudflare Observability / wrangler tail
  console.log(JSON.stringify(record));

  // Optional: forward to a backend endpoint that appends to a real log file on disk
  if (env.VISIT_LOG_WEBHOOK_URL && ctx?.waitUntil) {
    const sinkHeaders = { "content-type": "application/json" };
    if (env.VISIT_LOG_SECRET) {
      sinkHeaders["x-log-secret"] = env.VISIT_LOG_SECRET;
    }
    ctx.waitUntil(
      fetch(env.VISIT_LOG_WEBHOOK_URL, {
        method: "POST",
        headers: sinkHeaders,
        body: JSON.stringify(record),
      }).catch(() => {})
    );
  }
}

async function proxyToBackend(request, env, url) {
  const upstreamBase = (env.UPSTREAM_API || DEFAULT_UPSTREAM_API).replace(/\/+$/, "");
  const target = `${upstreamBase}${url.pathname}${url.search}`;
  const init = {
    method: request.method,
    headers: hopSafeHeaders(request, env),
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    redirect: "manual",
  };
  const upstreamRes = await fetch(target, init);

  const resHeaders = new Headers(upstreamRes.headers);
  if (typeof upstreamRes.headers.getSetCookie === "function") {
    resHeaders.delete("set-cookie");
    for (const cookie of upstreamRes.headers.getSetCookie()) {
      resHeaders.append("set-cookie", cookie);
    }
  }
  resHeaders.set("cache-control", "no-store, no-cache, must-revalidate, private");
  resHeaders.set("x-content-type-options", "nosniff");

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;

    if (url.pathname === "/api/media") {
      response = Response.json(
        { video: "video_1.mp4", videos: ["video_1.mp4"] },
        { headers: { "cache-control": "no-store" } }
      );
    } else if (url.pathname === "/api/health") {
      response = Response.json(
        {
          ok: true,
          mode: "edge-ui-option-a",
          has_gemini_key: Boolean(env.GEMINI_API_KEY),
          gemini_model: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        },
        { headers: { "cache-control": "no-store" } }
      );
    } else if (url.pathname === "/api/ai" && request.method === "POST") {
      if (env.ROUTE_AI_TO_BACKEND === "1") {
        response = await proxyToBackend(request, env, url);
      } else if (!env.GEMINI_API_KEY) {
        response = Response.json(
          { reply: "Server GEMINI_API_KEY secret not set in Cloudflare Worker.", route_code: null },
          { status: 503, headers: { "cache-control": "no-store" } }
        );
      } else {
        const body = await request.json().catch(() => ({}));
        const prompt = String(body.prompt || body.message || "").trim();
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
        response = Response.json(
          { prompt, reply, route_code: null },
          { headers: { "cache-control": "no-store" } }
        );
      }
    } else if (url.pathname.startsWith("/api/")) {
      response = await proxyToBackend(request, env, url);
    } else if (env.ASSETS) {
      response = await env.ASSETS.fetch(request);
    } else {
      response = new Response("ASSETS binding missing", { status: 500 });
    }

    logVisit(request, env, ctx, url, response.status);
    return response;
  },
};
