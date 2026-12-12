// Chuchee AR Play — AI chat worker (Cloudflare Workers AI)
//
// No external API key: uses the Workers AI binding (env.AI) on nick's own
// Cloudflare account, free tier. Groq signup errored and Gemini wanted
// billing info, so this replaced both.
//
// Modes:
//   {mode:"chat", character, message, personality, context, memories, history}
//     -> {reply}
//   {mode:"exchange", a, b, context, state, bond}
//     -> {lines:[{who,text}, ...]}

const ALLOWED_ORIGIN = "https://chuchee93.github.io";
const MODEL = "@cf/meta/llama-3.2-3b-instruct";

const PERSONALITY = {
  chu: "Chuchee (Chu), a sweet blue dog girl with floppy ears and a pink flower. Warm, playful, a little lazy, loves her garden, muffins, fetch, and nick. Short cute sentences, occasional emoji.",
  mochi: "Mochi, a cozy orange tabby cat baker. Gentle, sleepy-sweet, food-obsessed, runs the bakery, naps in sunbeams. Soft 'mrrp' sounds.",
  clover: "Clover, an energetic white bunny gardener. Bouncy, cheerful, flower-obsessed, runs the flower stand, always mid-hop.",
  pip: "Pip, a dreamy sky-blue bird girl. Gentle, musical, loves the sky, songs, kites and stories, runs the toy and gift stand.",
  bramble: "Bramble, a warm orange fox shopkeeper. Friendly merchant of the Paw Shop, fair prices, proud of the town, tail always wagging.",
};
const NAME = { chu: "Chuchee", mochi: "Mochi", clover: "Clover", pip: "Pip", bramble: "Bramble" };

// ---- Budget guard (nick: never hit the free limit) ----
// Workers AI free tier = 10,000 neurons/day. Split evenly: 2,000 estimated
// neurons per character per day hard cap (Chu, Mochi, Clover, Pip, Bramble);
// a capped character falls back to scripted dialogue, others unaffected.
// Global safety stop at 9,000 estimated neurons (1,000 margin).
// Estimate is deliberately ~3x the published llama-3.1-8b neuron rates
// (~0.026/input token, ~0.075/output token): we charge 0.08/input token
// and 0.23/output token. Typical chat (~250 in + 60 out) ~= 34 est. neurons,
// so 2,000 allows ~58 AI chats per character per day worst-case, while real
// usage lands near 11 neurons/message (~1/3 of estimate).
const CHAR_DAILY_CAP = 2000;
const GLOBAL_DAILY_CAP = 9000;
let budgetDay = "";
let charUsed = {};   // per-character estimated neurons today
let globalUsed = 0;
function rollDay() {
  const d = new Date().toISOString().slice(0, 10); // UTC day, matches CF reset
  if (d !== budgetDay) { budgetDay = d; charUsed = {}; globalUsed = 0; }
}
function estimateNeurons(inputChars, maxOutTokens) {
  return Math.ceil((inputChars / 4) * 0.08 + maxOutTokens * 0.23);
}
// Reserve budget before calling AI. charges: {charId: estNeurons}
function reserve(charges) {
  rollDay();
  let total = 0;
  for (const [id, est] of Object.entries(charges)) {
    if ((charUsed[id] || 0) + est > CHAR_DAILY_CAP) return false;
    total += est;
  }
  if (globalUsed + total > GLOBAL_DAILY_CAP) return false;
  for (const [id, est] of Object.entries(charges))
    charUsed[id] = (charUsed[id] || 0) + est;
  globalUsed += total;
  return true;
}
// brief cache for identical chat context (10 min) — free repeat replies
const replyCache = new Map();
function cacheGet(key) {
  const e = replyCache.get(key);
  if (e && Date.now() - e.t < 600000) return e.v;
  replyCache.delete(key); return null;
}
function cacheSet(key, v) {
  if (replyCache.size > 200) replyCache.clear();
  replyCache.set(key, { t: Date.now(), v });
}
// per-IP + global rate limits (in-memory; reset on worker restart)
const hits = new Map(); const globalHits = [];
function rateLimited(ip) {
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t); hits.set(ip, arr);
  while (globalHits.length && t - globalHits[0] >= 60000) globalHits.shift();
  globalHits.push(t);
  return arr.length > 10 || globalHits.length > 30;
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
function budgetState() {
  rollDay();
  const chars = {};
  for (const id of Object.keys(NAME)) chars[id] = { used: charUsed[id] || 0, cap: CHAR_DAILY_CAP };
  return { day: budgetDay, chars, global: { used: globalUsed, cap: GLOBAL_DAILY_CAP } };
}

async function ai(env, system, turns, maxTokens) {
  // turns: [{role:"user"|"assistant", content}]
  const out = await env.AI.run(MODEL, {
    messages: [{ role: "system", content: system }, ...turns],
    max_tokens: maxTokens,
    temperature: 0.85,
  });
  return String(out?.response || "").trim();
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (req.method !== "POST") return json({ error: "POST only" }, 405, origin);
    if (origin && origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
    if (!env.AI) return json({ error: "AI binding not configured" }, 503, origin);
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
          "Current town state: " + JSON.stringify(ctx).slice(0, 350) +
          ". Memories: " + (body.memories || []).slice(0, 3).join(" | ").slice(0, 300);
        const history = (body.history || []).slice(-4).map((m) => ({
          role: m.who === "you" ? "user" : "assistant",
          content: String(m.text || "").slice(0, 300),
        }));
        const cacheKey = id + "|" + message.toLowerCase() + "|" +
          JSON.stringify(ctx).slice(0, 200);
        const cached = cacheGet(cacheKey);
        if (cached) return json({ reply: cached, cached: true, budget: budgetState() }, 200, origin);
        const est = estimateNeurons(system.length + message.length +
          history.reduce((n, m) => n + m.content.length, 0), 60);
        if (!reserve({ [id]: est }))
          return json({ error: "daily AI budget reached for " + id }, 429, origin);
        const reply = await ai(env, system,
          [...history, { role: "user", content: message }], 60);
        if (reply) cacheSet(cacheKey, reply.slice(0, 300));
        if (!reply) return json({ error: "empty reply" }, 502, origin);
        return json({ reply: reply.slice(0, 300), budget: budgetState() }, 200, origin);
      }

      if (body.mode === "exchange") {
        const a = NAME[body.a] ? body.a : "mochi";
        const b = NAME[body.b] ? body.b : "clover";
        const system =
          "Write a tiny cozy conversation between two villagers in a cute farming town. " +
          NAME[a] + ": " + PERSONALITY[a] + " " + NAME[b] + ": " + PERSONALITY[b] +
          " Context: " + String(body.context || "greeting") +
          ". Town state: " + JSON.stringify(body.state || {}).slice(0, 300) +
          ". Friendship bond: " + (body.bond ?? "n/a") +
          ". Output ONLY 4 lines, alternating speakers, format exactly:\n" +
          a + ": <line>\n" + b + ": <line>\n" + a + ": <line>\n" + b + ": <line>\n" +
          "Each line max 14 words, warm, in character, occasional emoji.";
        const est = estimateNeurons(system.length + 30, 90);
        if (!reserve({ [a]: Math.ceil(est / 2), [b]: Math.ceil(est / 2) }))
          return json({ error: "daily AI budget reached" }, 429, origin);
        const text = await ai(env, system, [{ role: "user", content: "Write the conversation now." }], 90);
        const lines = text.split("\n").map((l) => {
          const m = l.match(/^\s*(chu|mochi|clover|pip|bramble)\s*:\s*(.+)$/i);
          return m ? { who: m[1].toLowerCase(), text: m[2].trim().slice(0, 160) } : null;
        }).filter(Boolean).slice(0, 4);
        if (lines.length < 2) return json({ error: "no lines" }, 502, origin);
        return json({ lines, budget: budgetState() }, 200, origin);
      }

      return json({ error: "unknown mode" }, 400, origin);
    } catch (e) {
      return json({ error: "AI unavailable", detail: String(e && e.message || e).slice(0, 200) }, 502, origin);
    }
  },
};
