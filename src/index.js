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
        gemini_model: env.GEMINI_MODEL || "gemini-2.5-flash"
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
      const model = env.GEMINI_MODEL || "gemini-2.5-flash";

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }]
          })
        }
      );
      const data = await res.json().catch(() => ({}));
      const reply =
        data?.candidates?.[0]?.content?.parts?.[0]?.text ||
        data?.error?.message ||
        "No reply from Gemini.";
      return Response.json({ prompt, reply, route_code: null });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("ASSETS binding missing", { status: 500 });
  }
};
