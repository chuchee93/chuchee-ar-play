// Chuchee AR Play — AI chat worker (Cloudflare Workers)
//
// Holds the Google Gemini API key as a worker secret so the public GitHub Pages
// game never exposes it. Deploy AFTER nick provides a free Gemini key (aistudio.google.com) via
// secure storage:
//   wrangler secret put GEMINI_API_KEY
//   wrangler deploy
// Then set CHAT_API_URL in index.html to the worker URL and publish.
//
// Modes:
//   {mode:"chat", character, message, personality, context, memories, history}
//     -> {reply}
//   {mode:"exchange", a, b, context, state, bond}
//     -> {lines:[{who,text}, ...]}

const ALLOWED_ORIGIN = "https://chuchee93.github.io";
const MODEL = "gemini-2.0-flash"; // Gemini free-tier flash model
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent";

const PERSONALITY = {
  chu: "Chuchee (Chu), a sweet blue dog girl with floppy ears and a pink flower. Warm, playful, a little lazy, loves her garden, muffins, fetch, and nick. Short cute sentences, occasional emoji.",
  mochi: "Mochi, a cozy orange tabby cat baker. Gentle, sleepy-sweet, food-obsessed, runs the bakery, naps in sunbeams. Soft 'mrrp' sounds.",
  clover: "Clover, an energetic white bunny gardener. Bouncy, cheerful, flower-obsessed, runs the flower stand, always mid-hop.",
  pip: "Pip, a dreamy sky-blue bird girl. Gentle, musical, loves the sky, songs, kites and stories, runs the toy and gift stand.",
  bramble: "Bramble, a warm orange fox shopkeeper. Friendly merchant of the Paw Shop, fair prices, proud of the town, tail always wagging.",
};
const NAME = { chu: "Chuchee", mochi: "Mochi", clover: "Clover", pip: "Pip", bramble: "Bramble" };

// simple per-IP rate limit (in-memory; resets on worker restart)
const hits = new Map();
function rateLimited(ip) {
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t);
  hits.set(ip, arr);
  return arr.length > 20; // 20 requests/minute/IP — inside free tier
}

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };
}
const json = (obj, status, origin) =>
  new Response(JSON.stringify(obj), { status, headers: cors(origin) });

async function gemini(env, system, turns, maxTokens) {
  // turns: [{role:"user"|"model", text}]
  const r = await fetch(GEMINI_URL, {
    method: "POST",
    headers: {
      "x-goog-api-key": env.GEMINI_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
      generationConfig: { maxOutputTokens: maxTokens, temperature: 0.85 },
    }),
  });
  if (!r.ok) throw new Error("gemini " + r.status);
  const j = await r.json();
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (req.method !== "POST") return json({ error: "POST only" }, 405, origin);
    if (origin && origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
    if (!env.GEMINI_API_KEY) return json({ error: "AI not configured yet" }, 503, origin);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) return json({ error: "slow down a little" }, 429, origin);

    let body;
    try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }

    try {
      if (body.mode === "chat") {
        const id = NAME[body.character] ? body.character : "chu";
        const message = String(body.message || "").slice(0, 300);
        if (!message) return json({ error: "empty message" }, 400, origin);
        const ctx = body.context || {};
        const system =
          "You are " + PERSONALITY[id] +
          " You live in a cozy little town with Chuchee, Mochi, Clover, Pip and Bramble. " +
          "Reply in character, warm and brief: 1-2 short sentences, max 40 words. " +
          "Never break character, never mention being an AI or a language model. " +
          "Current town state: " + JSON.stringify(ctx).slice(0, 600) +
          ". Memories: " + (body.memories || []).slice(0, 6).join(" | ").slice(0, 600);
        const history = (body.history || []).slice(-8).map((m) => ({
          role: m.who === "you" ? "user" : "model",
          text: String(m.text || "").slice(0, 300),
        }));
        const reply = await gemini(env, system,
          [...history, { role: "user", text: message }], 90);
        return json({ reply: reply.slice(0, 300) }, 200, origin);
      }

      if (body.mode === "exchange") {
        const a = NAME[body.a] ? body.a : "mochi";
        const b = NAME[body.b] ? body.b : "clover";
        const system =
          "Write a tiny cozy conversation between two villagers in a cute farming town. " +
          NAME[a] + ": " + PERSONALITY[a] + " " + NAME[b] + ": " + PERSONALITY[b] +
          " Context: " + String(body.context || "greeting") +
          ". Town state: " + JSON.stringify(body.state || {}).slice(0, 500) +
          ". Friendship bond: " + (body.bond ?? "n/a") +
          ". Output ONLY 4 lines, alternating speakers, format exactly:\n" +
          a + ": <line>\n" + b + ": <line>\n" + a + ": <line>\n" + b + ": <line>\n" +
          "Each line max 14 words, warm, in character, occasional emoji.";
        const text = await gemini(env, system, [{ role: "user", text: "Write the conversation now." }], 160);
        const lines = text.split("\n").map((l) => {
          const m = l.match(/^\s*(chu|mochi|clover|pip|bramble)\s*:\s*(.+)$/i);
          return m ? { who: m[1].toLowerCase(), text: m[2].trim().slice(0, 160) } : null;
        }).filter(Boolean).slice(0, 4);
        if (lines.length < 2) return json({ error: "no lines" }, 502, origin);
        return json({ lines }, 200, origin);
      }

      return json({ error: "unknown mode" }, 400, origin);
    } catch (e) {
      return json({ error: "AI unavailable" }, 502, origin);
    }
  },
};
