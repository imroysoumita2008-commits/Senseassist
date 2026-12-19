const MODEL = "anthropic/claude-sonnet-4.6";
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 12;
const requestCounts = new Map();

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function allowedRequest(req) {
  const now = Date.now();
  const ip = (req.headers["x-forwarded-for"] || "unknown").toString().split(",")[0].trim();
  const entry = requestCounts.get(ip);
  if (!entry || now - entry.startedAt > WINDOW_MS) {
    requestCounts.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  if (entry.count >= MAX_REQUESTS_PER_WINDOW) return false;
  entry.count += 1;
  return true;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Method not allowed." });
  }

  if (!allowedRequest(req)) {
    return send(res, 429, { error: "Too many requests. Please wait a minute and try again." });
  }

  const apiKey = process.env.AI_GATEWAY_API_KEY || req.headers["x-vercel-oidc-token"] || process.env.VERCEL_OIDC_TOKEN;
  if (!apiKey) {
    return send(res, 503, {
      error: "AI is not configured yet. Add AI_GATEWAY_API_KEY in the Vercel project environment variables."
    });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body.prompt !== "string" || !body.prompt.trim()) {
    return send(res, 400, { error: "A prompt is required." });
  }

  const task = body.task;
  if (task !== "chat" && task !== "vision") {
    return send(res, 400, { error: "Unsupported AI task." });
  }
  if (body.prompt.length > 12000) {
    return send(res, 413, { error: "Please shorten your message and try again." });
  }

  const content = [{ type: "text", text: body.prompt.trim() }];
  if (task === "vision") {
    if (typeof body.image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(body.image)) {
      return send(res, 400, { error: "Please upload a JPG, PNG or WebP image." });
    }
    if (body.image.length > 4_000_000) {
      return send(res, 413, { error: "That image is too large. Please choose a smaller image." });
    }
    content.push({ type: "image_url", image_url: { url: body.image } });
  }

  const system = [
    "You are SenseAssist, an accessibility assistant for a general audience that may include children and teenagers.",
    "Use age-appropriate, respectful, non-explicit language. Do not provide sexual content, dangerous instructions, or instructions for self-harm.",
    "Help with accessibility, plain-language explanations, communication support, image descriptions, and reading visible text.",
    "For image descriptions, describe only what is reasonably visible. Clearly state uncertainty; do not guess identities, diagnoses, emotions, or sensitive personal traits.",
    "Never claim to identify a person. Do not make medical, legal, or emergency decisions. Encourage checking important or safety-critical information with a trusted person or qualified professional.",
    "Keep responses clear, concise, and in the language requested by the user."
  ].join(" ");

  try {
    const upstream = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: task === "vision" ? content : body.prompt.trim() }
        ],
        max_tokens: 1000,
        temperature: 0.4
      })
    });

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      console.error("AI Gateway request failed:", upstream.status, result.error?.message || "Unknown gateway error");
      return send(res, upstream.status === 429 ? 429 : 502, {
        error: upstream.status === 429
          ? "The AI service is busy. Please wait a moment and try again."
          : "The AI service could not complete that request. Please try again later."
      });
    }

    const answer = result.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) {
      return send(res, 502, { error: "The AI service returned an empty response. Please try again." });
    }
    return send(res, 200, { text: answer.trim() });
  } catch (error) {
    console.error("AI endpoint error:", error);
    return send(res, 500, { error: "Something went wrong while contacting the AI service." });
  }
};
