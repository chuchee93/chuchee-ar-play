// Chuchee AR Play — AI chat worker (Cloudflare Workers AI)
//
// No external API key: uses the Workers AI binding (env.AI) on nick's own
// Cloudflare account, free tier. Groq signup errored and Gemini wanted
// billing info, so this replaced both.
//
// Modes (exchange only — player chat input was removed to protect
// the daily AI limit; nick reads conversations in the Chat Log):
//   {mode:"exchange", a, b, context, state, bond}
//     -> {lines:[{who,text}, ...]}  hard cap: 2-4 lines, <=80 chars each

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
// usage lands near 1/3 of estimate. Lean exchange (max_tokens 56,
// <=4 lines x 80 chars, lean prompt + avoid-list) ~= 30 est. neurons
// total, ~15 per speaker. Cadence: target ~100 AI exchanges/day
// town-wide, hard max 115/day, >=5 min apart, waking hours only;
// 115 same-pair worst case ~= 1,725 est. per character < 2,000 cap.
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
    temperature: 1.0,
    top_p: 0.95,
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
      if (body.mode === "exchange") {
        const a = NAME[body.a] ? body.a : "mochi";
        const b = NAME[body.b] ? body.b : "clover";
        const avoidTopics = (Array.isArray(body.avoidTopics) ? body.avoidTopics : [])
          .slice(0, 10).map((t) => String(t).slice(0, 30)).join(", ");
        const avoidLines = (Array.isArray(body.avoidLines) ? body.avoidLines : [])
          .slice(0, 6).map((t) => String(t).slice(0, 50)).join(" | ");
        const system =
          "Write a tiny cozy casual conversation between two villagers in a cute farming town. " +
          NAME[a] + ": " + PERSONALITY[a] + " " + NAME[b] + ": " + PERSONALITY[b] +
          " Context: " + String(body.context || "greeting") +
          ". Talk casually about " + String(body.topic || "town life").slice(0, 60) +
          " — everyday town stuff (weather, gardens, shops, meals, friendship, seasons, events, what they are doing). " +
          "NEVER repeat earlier conversations. Avoid these recent topics: " + (avoidTopics || "none") +
          ". Do not reuse or paraphrase these recent lines: " + (avoidLines || "none") +
          (body.retry ? ". Your last try repeated a line — say something completely different." : "") +
          (body.wish ? ". IMPORTANT: one line MUST clearly wish for something specific the town is missing, starting with I wish our town had... (a bench, a festival, a library corner, a fountain, a market day, a bandstand) — sweet and in character; the other reacts warmly to the idea." : "") +
          ". Town state: " + JSON.stringify(body.state || {}).slice(0, 140) +
          ". Friendship bond: " + (body.bond ?? "n/a") +
          ". Output ONLY 4 lines, alternating speakers, format exactly:\n" +
          a + ": <line>\n" + b + ": <line>\n" + a + ": <line>\n" + b + ": <line>\n" +
          "Each line VERY short: max 80 characters, warm, in character, occasional emoji, fresh wording every time.";
        const est = estimateNeurons(system.length + 30, 56);
        if (!reserve({ [a]: Math.ceil(est / 2), [b]: Math.ceil(est / 2) }))
          return json({ error: "daily AI budget reached" }, 429, origin);
        const text = await ai(env, system, [{ role: "user", content: "Write the conversation now." }], 56);
        const lines = text.split("\n").map((l) => {
          const m = l.match(/^\s*(chu|mochi|clover|pip|bramble)\s*:\s*(.+)$/i);
          if (!m) return null;
          let t = m[2].trim();
          if (t.length > 80) t = t.slice(0, 80).replace(/\s+\S*$/, ""); // hard cap ~80 chars
          return { who: m[1].toLowerCase(), text: t };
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
