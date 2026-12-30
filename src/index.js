const DEFAULT_UPSTREAM_API = "http://78-154-103-7.sslip.io:16669";
const SESSION_COOKIE_NAME = "dedsec_sid";

function hopSafeHeaders(request, env) {
  const headers = new Headers(request.headers);
  for (const name of [
    "host", "content-length", "cf-connecting-ip", "cf-ray",
    "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
    "x-user", "x-operator", "x-role", "x-authenticated", "x-dedsec-worker-key",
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

function getCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

async function isAuthenticatedWithBackend(request, env) {
  const sid = getCookie(request, SESSION_COOKIE_NAME);
  if (!sid) return false;
  const upstreamBase = (env.UPSTREAM_API || DEFAULT_UPSTREAM_API).replace(/\/+$/, "");
  try {
    const res = await fetch(`${upstreamBase}/api/me`, {
      method: "GET",
      headers: hopSafeHeaders(request, env),
      cache: "no-store",
    });
    return res.status === 200;
  } catch (_) {
    return false;
  }
}

function withSecurityHeaders(response, isHtml = false) {
  const h = new Headers(response.headers);
  h.set("x-content-type-options", "nosniff");
  h.set("x-frame-options", "DENY");
  h.set("referrer-policy", "no-referrer");
  h.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  if (isHtml) {
    h.set("cache-control", "no-store, no-cache, must-revalidate, private");
    h.set("content-security-policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; media-src 'self' blob:; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

function logVisit(request, env, ctx, url, statusCode) {
  const record = {
    ts: new Date().toISOString(),
    ip: request.headers.get("cf-connecting-ip") || "0.0.0.0",
    country: request.cf?.country || "XX",
    asn: request.cf?.asn || "",
    method: request.method,
    path: url.pathname,
    status: statusCode,
    ua: (request.headers.get("user-agent") || "").slice(0, 200),
  };
  console.log(JSON.stringify(record));
  if (env.VISIT_LOG_WEBHOOK_URL && ctx?.waitUntil) {
    const sinkHeaders = { "content-type": "application/json" };
    if (env.VISIT_LOG_SECRET) sinkHeaders["x-log-secret"] = env.VISIT_LOG_SECRET;
    ctx.waitUntil(
      fetch(env.VISIT_LOG_WEBHOOK_URL, { method: "POST", headers: sinkHeaders, body: JSON.stringify(record) }).catch(() => {})
    );
  }
}

async function proxyToBackend(request, env, url) {
  const upstreamBase = (env.UPSTREAM_API || DEFAULT_UPSTREAM_API).replace(/\/+$/, "");
  const target = `${upstreamBase}${url.pathname}${url.search}`;
  const upstreamRes = await fetch(target, {
    method: request.method,
    headers: hopSafeHeaders(request, env),
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    redirect: "manual",
  });
  const resHeaders = new Headers(upstreamRes.headers);
  if (typeof upstreamRes.headers.getSetCookie === "function") {
    resHeaders.delete("set-cookie");
    for (const cookie of upstreamRes.headers.getSetCookie()) {
      resHeaders.append("set-cookie", cookie);
    }
  }
  resHeaders.set("cache-control", "no-store, no-cache, must-revalidate, private");
  resHeaders.set("x-content-type-options", "nosniff");
  return new Response(upstreamRes.body, { status: upstreamRes.status, statusText: upstreamRes.statusText, headers: resHeaders });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;

    if (url.pathname === "/api/media") {
      response = Response.json({ video: "video_1.mp4", videos: ["video_1.mp4"] }, { headers: { "cache-control": "no-store" } });
    } else if (url.pathname.startsWith("/api/")) {
      response = await proxyToBackend(request, env, url);
    } else if (url.pathname === "/login" || url.pathname === "/login.html") {
      if (!env.ASSETS) {
        response = new Response("ASSETS binding missing", { status: 500 });
      } else {
        const loginReq = new Request(new URL("/login.html", request.url), request);
        response = withSecurityHeaders(await env.ASSETS.fetch(loginReq), true);
      }
    } else if (url.pathname === "/" || url.pathname === "/index.html") {
      const authed = await isAuthenticatedWithBackend(request, env);
      if (!authed) {
        const nextParam = encodeURIComponent(url.pathname === "/index.html" ? "/" : url.pathname);
        response = new Response(null, {
          status: 302,
          headers: {
            Location: `/login?next=${nextParam}`,
            "cache-control": "no-store, no-cache, must-revalidate, private",
          },
        });
      } else if (!env.ASSETS) {
        response = new Response("ASSETS binding missing", { status: 500 });
      } else {
        const indexReq = new Request(new URL("/index.html", request.url), request);
        response = withSecurityHeaders(await env.ASSETS.fetch(indexReq), true);
      }
    } else if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      response = withSecurityHeaders(assetRes, false);
    } else {
      response = new Response("ASSETS binding missing", { status: 500 });
    }

    logVisit(request, env, ctx, url, response.status);
    return response;
  },
};
