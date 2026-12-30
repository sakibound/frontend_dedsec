const DEFAULT_UPSTREAM = "http://78-154-103-7.sslip.io:16669";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

function getUpstreamBase(env) {
  const raw = (env.UPSTREAM_API || DEFAULT_UPSTREAM).trim();
  return raw.replace(/\/+$/, "");
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return "";
}

function buildUpstreamHeaders(request, env, includeBodyContentType = true) {
  const headers = new Headers();
  const cookie = request.headers.get("Cookie");
  if (cookie) headers.set("Cookie", cookie);

  const csrf = request.headers.get("X-CSRF-Token");
  if (csrf) headers.set("X-CSRF-Token", csrf);

  const accept = request.headers.get("Accept");
  if (accept) headers.set("Accept", accept);

  const origin = request.headers.get("Origin");
  if (origin) headers.set("Origin", origin);

  const ua = request.headers.get("User-Agent");
  if (ua) headers.set("User-Agent", ua);

  const contentType = request.headers.get("Content-Type");
  if (includeBodyContentType && contentType) {
    headers.set("Content-Type", contentType);
  }

  const clientIp = request.headers.get("CF-Connecting-IP");
  if (clientIp) headers.set("X-Forwarded-For", clientIp);

  if (env.DEDSEC_WORKER_SECRET) {
    headers.set("x-dedsec-worker-key", env.DEDSEC_WORKER_SECRET);
  }

  return headers;
}

async function isAuthenticated(request, env) {
  const sid = getCookie(request, "dedsec_sid");
  if (!sid) return false;

  try {
    const upstream = getUpstreamBase(env);
    const res = await fetch(`${upstream}/api/me`, {
      method: "GET",
      headers: buildUpstreamHeaders(request, env, false),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

function redirectToLogin(request) {
  const url = new URL(request.url);
  const target = new URL("/login", url.origin);
  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      ...NO_STORE_HEADERS,
    },
  });
}

async function serveAsset(request, env, pathname, extraHeaders = {}) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
    return new Response("ASSETS binding missing", { status: 500 });
  }
  const url = new URL(request.url);
  url.pathname = pathname;
  url.search = "";
  const assetReq = new Request(url.toString(), {
    method: "GET",
    headers: request.headers,
  });
  const res = await env.ASSETS.fetch(assetReq);
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function proxyApi(request, env) {
  const url = new URL(request.url);
  const upstream = getUpstreamBase(env);
  const targetUrl = `${upstream}${url.pathname}${url.search}`;

  const hasBody = !["GET", "HEAD"].includes(request.method.toUpperCase());
  const init = {
    method: request.method,
    headers: buildUpstreamHeaders(request, env, hasBody),
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  };

  const upstreamRes = await fetch(targetUrl, init);
  const headers = new Headers(upstreamRes.headers);

  // Avoid caching authenticated/API responses at the edge
  headers.set("Cache-Control", "no-store");

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers,
  });
}

async function sendVisitWebhook(request, env, pathname) {
  const webhookUrl = (env.VISIT_LOG_WEBHOOK_URL || "").trim();
  if (!webhookUrl) return;

  const payload = {
    path: pathname,
    ip: request.headers.get("CF-Connecting-IP") || "",
    ua: request.headers.get("User-Agent") || "",
    ts: new Date().toISOString(),
  };

  const headers = { "Content-Type": "application/json" };
  if (env.VISIT_LOG_SECRET) {
    headers["X-Webhook-Secret"] = env.VISIT_LOG_SECRET;
  }

  await fetch(webhookUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  }).catch(() => {});
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. API proxy (never redirected to /login)
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return proxyApi(request, env);
    }

    // 2. Public login page (never gated by auth redirect to avoid loops)
    if (pathname === "/login" || pathname === "/login.html") {
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(sendVisitWebhook(request, env, "/login"));
      }
      return serveAsset(request, env, "/login.html", NO_STORE_HEADERS);
    }

    // 3. Public background media used on /login
    if (pathname === "/video_1.mp4") {
      return serveAsset(request, env, "/video_1.mp4", {
        "Cache-Control": "public, max-age=3600",
      });
    }

    // 4. Protected workstation routes (/, /index.html, and any other UI path)
    const authed = await isAuthenticated(request, env);
    if (!authed) {
      return redirectToLogin(request);
    }

    if (pathname === "/" || pathname === "/index.html") {
      return serveAsset(request, env, "/index.html", NO_STORE_HEADERS);
    }

    // Authenticated static assets
    const assetRes = await serveAsset(request, env, pathname, NO_STORE_HEADERS);
    if (assetRes.status === 404) {
      return serveAsset(request, env, "/index.html", NO_STORE_HEADERS);
    }
    return assetRes;
  },
};
