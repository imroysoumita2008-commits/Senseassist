const MODEL = "gemini-3.8-flash";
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
  if (req.method === "GET") {
    return send(res, 200, {
      ok: true,
      provider: "Gemini",
      model: MODEL,
      keyConfigured: Boolean(process.env.GEMINI_API_KEY)
    });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "Method not allowed." });
  }

  if (!allowedRequest(req)) {
    return send(res, 429, { error: "Too many requests. Please wait a minute and try again." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return send(res, 503, {
      error: "AI is not configured yet. Add GEMINI_API_KEY in the Vercel project environment variables."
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

  const system = [
    "You are Fly, the AI accessibility assistant inside SenseAssist. Help a general audience that may include children and teenagers.",
    "Use age-appropriate, respectful, non-explicit language. Do not provide sexual content, dangerous instructions, or instructions for self-harm.",
    "Help with accessibility, plain-language explanations, communication support, image descriptions, and reading visible text.",
    "For image descriptions, describe only what is reasonably visible. Clearly state uncertainty; do not guess identities, diagnoses, emotions, or sensitive personal traits.",
    "Never claim to identify a person. Do not make medical, legal, or emergency decisions. Encourage checking important or safety-critical information with a trusted person or qualified professional.",
    "Answer directly in the user's language. Be concise and practical; avoid introductions and repetition."
  ].join(" ");

  const parts = [{ text: body.prompt.trim() }];
  if (task === "vision") {
    if (typeof body.image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(body.image)) {
      return send(res, 400, { error: "Please upload a JPG, PNG or WebP image." });
    }
    if (body.image.length > 4_000_000) {
      return send(res, 413, { error: "That image is too large. Please choose a smaller image." });
    }
    const match = body.image.match(/^data:(image\/(?:jpeg|png|webp));base64,([\s\S]+)$/);
    if (!match) return send(res, 400, { error: "The image could not be read. Please choose it again." });
    parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
  }

  try {
    const requestOptions = {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts }],
        generationConfig: { maxOutputTokens: body.responseMode === "voice" ? 96 : 240 }
      })
    };

    // Retry temporary Gemini overloads/timeouts twice with a short backoff.
    let upstream;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        upstream = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent",
          requestOptions
        );
      } catch (networkError) {
        if (attempt === 2) throw networkError;
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      if (![500, 502, 503, 504].includes(upstream.status) || attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      const providerMessage = typeof result.error?.message === "string"
        ? result.error.message.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[hidden]").slice(0, 240)
        : "No additional details were provided.";
      console.error("Gemini API request failed:", upstream.status, providerMessage);
      if (upstream.status === 429) {
        return send(res, 429, { error: "The AI service is busy or its usage limit has been reached. Please try again later." });
      }
      if (upstream.status === 400 || upstream.status === 403 || upstream.status === 401 || upstream.status === 404) {
        return send(res, 502, { error: "Gemini API error (" + upstream.status + "): " + providerMessage });
      }
      return send(res, 502, { error: "Gemini API error (" + upstream.status + "). Please try again later." });
    }

    const answer = (result.candidates?.[0]?.content?.parts || [])
      .map(part => typeof part.text === "string" ? part.text : "")
      .join("")
      .trim();

    if (!answer) {
      return send(res, 502, { error: "The AI service returned an empty response. Please try again." });
    }
    return send(res, 200, { text: answer });
  } catch (error) {
    console.error("AI endpoint error:", error?.message || "Unknown error");
    return send(res, 500, { error: "Something went wrong while contacting the AI service." });
  }
};
