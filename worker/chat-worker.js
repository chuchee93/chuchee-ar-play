// Chuchee AR Play — AI chat worker (Cloudflare Workers AI)
//
// No external API key: uses the Workers AI binding (env.AI) on nick's own
// Cloudflare account, free tier. Groq signup errored and Gemini wanted
// billing info, so this replaced both.
//
// Modes (exchange only — player chat input was removed to protect
// the daily AI limit; nick reads conversations in the Chat Log):
//   POST / {mode:"exchange", a, b, context, state, bond}
//     -> {lines:[{who,text}, ...]}  hard cap: 2-4 lines, <=80 chars each
// Wish inbox (nick approved Dec 12): ~1-in-10 exchanges voice a 💡 wish
// for something the town is missing. The game posts just that wish here so
// Chu can check daily and bring ideas to nick for approval — never built
// without his OK.
//   POST /wish {character, text, reason, timestamp, where}  (origin-locked, rate-limited)
//   Exchange state may carry a plain-words town briefing (needs diary,
//   nick Dec 15): real repeated struggles + what the town already has.
//   GET  /wishes?since=<ms>  (Authorization: Bearer <WISH_READ_TOKEN>)
//   DELETE /wish?key=<key>   (same token; cleanup)
// Storage: R2 binding WISHES_BUCKET (existing snackdash-menu bucket,
// chuchee-wishes/ prefix) — the API token cannot create KV namespaces
// (401), so R2 is the durable store. Read token is a worker plain_text
// binding set at deploy time, never present in public game code.

const ALLOWED_ORIGIN = "https://chuchee93.github.io";
const MODEL = "@cf/meta/llama-3.2-3b-instruct";

const PERSONALITY = {
  chu: "Chuchee (Chu), a sweet blue dog girl with floppy ears and a pink flower. Warm, playful, a little lazy, loves her garden, muffins, fetch, and nick. Short cute sentences, occasional emoji.",
  mochi: "Mochi, a cozy orange tabby cat baker. Gentle, sleepy-sweet, food-obsessed, runs the bakery, naps in sunbeams. Soft 'mrrp' sounds.",
  clover: "Clover, an energetic white bunny gardener. Bouncy, cheerful, flower-obsessed, runs the flower stand, always mid-hop.",
  pip: "Pip, a dreamy sky-blue bird girl. Gentle, musical, loves the sky, songs, kites and stories, runs the toy and gift stand.",
  bramble: "Bramble, a warm orange fox shopkeeper. Friendly merchant of the Paw Shop, fair prices, proud of the town, tail always wagging.",
  penny: "Penny, a wise barn-owl banker with round gold glasses and a burgundy bow tie. Precise, kind, counts everything twice, runs the Paw Bank 9 to 3. Soft 'hoo' sounds.",
  juniper: "Juniper, a gentle deer librarian with small antlers, round glasses and a sage cardigan. Soft-spoken, thoughtful, runs the Paw Library 8 to 4, loves books, quiet corners and helping friends find the right story.",
};
const NAME = { chu: "Chuchee", mochi: "Mochi", clover: "Clover", pip: "Pip", bramble: "Bramble", penny: "Penny", juniper: "Juniper" };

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
const CHAR_DAILY_CAP = 1428; // 10,000 neurons / 7 characters (nick)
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
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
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
    temperature: 0.8,
    top_p: 0.95,
  });
  return String(out?.response || "").trim();
}

// ---- Wish inbox ----
const WISH_PREFIX = "chuchee-wishes/";
const wishHits = new Map();
function wishRateLimited(ip) {
  const t = Date.now();
  const arr = (wishHits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t); wishHits.set(ip, arr);
  return arr.length > 10; // wishes are ~10/day; 10/min is plenty
}
function readAuthed(req, env) {
  const tok = env.WISH_READ_TOKEN || "";
  if (!tok) return false;
  const auth = req.headers.get("Authorization") || "";
  return auth === "Bearer " + tok;
}
async function handleWishPost(req, env, origin) {
  if (!env.WISHES_BUCKET) return json({ error: "wish store not configured" }, 503, origin);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  if (wishRateLimited(ip)) return json({ error: "slow down a little" }, 429, origin);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const character = NAME[body.character] ? body.character : null;
  const text = String(body.text || "").trim().slice(0, 200);
  if (!character || !text) return json({ error: "character and text required" }, 400, origin);
  const ts = Number(body.timestamp) > 0 ? Number(body.timestamp) : Date.now();
  // status (nick, Dec 15): "new" = fresh wish; "approved" = nick
  // tapped Approve in the Wishes panel, Chu builds it in an update;
  // "passed" = not this one, don't bring it again. Backward
  // compatible: old posts without status read as "new".
  const status = ["new", "approved", "passed", "fulfilled"].includes(body.status)
    ? body.status : "new";
  const entry = {
    character, name: NAME[character], text,
    reason: String(body.reason || "").slice(0, 200),
    status, wishId: String(body.wishId || "").slice(0, 80),
    timestamp: ts, where: String(body.where || "").slice(0, 40),
    test: body.test === true, receivedAt: Date.now(),
  };
  const key = WISH_PREFIX + ts + "-" + Math.random().toString(36).slice(2, 10) + ".json";
  await env.WISHES_BUCKET.put(key, JSON.stringify(entry),
    { httpMetadata: { contentType: "application/json" } });
  return json({ ok: true, key }, 200, origin);
}
async function handleWishesGet(req, env, origin, url) {
  if (!readAuthed(req, env)) return json({ error: "unauthorized" }, 401, origin);
  if (!env.WISHES_BUCKET) return json({ error: "wish store not configured" }, 503, origin);
  const since = Number(url.searchParams.get("since") || 0);
  const listed = await env.WISHES_BUCKET.list({ prefix: WISH_PREFIX, limit: 500 });
  const wishes = [];
  for (const obj of listed.objects) {
    const m = obj.key.slice(WISH_PREFIX.length).match(/^(\d+)-/);
    if (since && m && Number(m[1]) <= since) continue;
    const got = await env.WISHES_BUCKET.get(obj.key);
    if (!got) continue;
    try { wishes.push({ key: obj.key, ...(await got.json()) }); } catch { /* skip bad */ }
  }
  wishes.sort((x, y) => x.timestamp - y.timestamp);
  return json({ wishes }, 200, origin);
}
async function handleWishDelete(req, env, origin, url) {
  if (!readAuthed(req, env)) return json({ error: "unauthorized" }, 401, origin);
  if (!env.WISHES_BUCKET) return json({ error: "wish store not configured" }, 503, origin);
  const key = url.searchParams.get("key") || "";
  if (!key.startsWith(WISH_PREFIX)) return json({ error: "bad key" }, 400, origin);
  await env.WISHES_BUCKET.delete(key);
  return json({ ok: true }, 200, origin);
}

// ---- Pinball global leaderboard (top 50, no PII) ----
const PIN_KEY = "pinball/leaderboard.json";
async function pinLoad(env) {
  try { const o = await env.WISHES_BUCKET.get(PIN_KEY); if (!o) return [];
    const d = await o.json(); return Array.isArray(d.scores) ? d.scores : []; } catch { return []; }
}
async function pinSha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 24);
}
async function handlePinball(req, env, origin) {
  if (!env.WISHES_BUCKET) return json({ error: "store not configured" }, 503, origin);
  if (req.method === "GET") return json({ scores: (await pinLoad(env)).slice(0, 50) }, 200, origin);
  let body; try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const name = String(body.name || "").replace(/[^\w .'-]/g, "").trim().slice(0, 16);
  const score = Math.floor(Number(body.score));
  const rank = String(body.rank || "").replace(/[^\w ]/g, "").slice(0, 24);
  const secs = Math.floor(Number(body.secs) || 0);
  if (name.length < 2) return json({ error: "name too short" }, 400, origin);
  if (!Number.isFinite(score) || score < 1000 || score > 50000000) return json({ error: "score out of range" }, 400, origin);
  if (secs < 20 || secs > 7200) return json({ error: "game time out of range" }, 400, origin);
  if (score > 2500000 * (secs / 60) + 1000000) return json({ error: "score too high for game time" }, 400, origin);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const rk = "pinball/rate/" + (await pinSha(ip)) + ".json";
  const prev = await env.WISHES_BUCKET.get(rk);
  if (prev) { const t = (await prev.json()).t || 0;
    if (Date.now() - t < 30000) return json({ error: "slow down, cadet" }, 429, origin); }
  await env.WISHES_BUCKET.put(rk, JSON.stringify({ t: Date.now() }));
  const scores = await pinLoad(env);
  const entry = { name, score, rank, date: new Date().toISOString().slice(0, 10) };
  scores.push(entry); scores.sort((a, b) => b.score - a.score);
  const top = scores.slice(0, 50);
  await env.WISHES_BUCKET.put(PIN_KEY, JSON.stringify({ scores: top }),
    { httpMetadata: { contentType: "application/json" } });
  const place = top.indexOf(entry) + 1;
  return json({ ok: true, place: place || null, scores: top }, 200, origin);
}
async function handlePinballDelete(req, env, origin) {
  if (!readAuthed(req, env)) return json({ error: "unauthorized" }, 401, origin);
  if (!env.WISHES_BUCKET) return json({ error: "store not configured" }, 503, origin);
  let body; try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const removeScores = Array.isArray(body.scores)
    ? body.scores.map((s) => Math.floor(Number(s))).filter((s) => Number.isFinite(s) && s > 0).slice(0, 50)
    : [];
  if (!removeScores.length) return json({ error: "scores required" }, 400, origin);
  const scores = await pinLoad(env);
  const removed = [];
  for (const score of removeScores) {
    const idx = scores.findIndex((entry) => entry.score === score);
    if (idx >= 0) removed.push(scores.splice(idx, 1)[0]);
  }
  await env.WISHES_BUCKET.put(PIN_KEY, JSON.stringify({ scores: scores.slice(0, 50) }),
    { httpMetadata: { contentType: "application/json" } });
  return json({ ok: true, removed, scores: scores.slice(0, 50) }, 200, origin);
}

// ---- Chuchee care-status snapshot (real GitHub Pages game -> care alerts) ----
// Game POSTs a small no-PII snapshot while open; cron GETs it token-authed.
// This replaces reading the outdated Muse space for care alerts.
const CARE_KEY = "chuchee-care/latest.json";
const careHits = new Map();
function careRateLimited(ip) {
  const t = Date.now();
  const arr = (careHits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t); careHits.set(ip, arr);
  return arr.length > 12; // game sends ~1/min + hide/change, 12/min is plenty
}
const careNum = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
};
async function handleCarePost(req, env, origin) {
  if (!env.WISHES_BUCKET) return json({ error: "store not configured" }, 503, origin);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  if (careRateLimited(ip)) return json({ error: "slow down a little" }, 429, origin);
  let body; try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const stats = {};
  for (const k of ["hunger", "cleanliness", "energy", "happiness", "health", "bathroom"])
    stats[k] = careNum(body.stats && body.stats[k]);
  if (Object.values(stats).every((v) => v === null))
    return json({ error: "stats required" }, 400, origin);
  const snap = {
    stats,
    awake: body.awake === true,
    sleeping: body.sleeping === true,
    napping: body.napping === true,
    room: String(body.room || "").slice(0, 40),
    activity: String(body.activity || "").slice(0, 60),
    version: String(body.version || "").slice(0, 20),
    clientAt: Number(body.timestamp) > 0 ? Number(body.timestamp) : Date.now(),
    receivedAt: Date.now(),
    source: "github-pages",
  };
  await env.WISHES_BUCKET.put(CARE_KEY, JSON.stringify(snap),
    { httpMetadata: { contentType: "application/json" } });
  return json({ ok: true, receivedAt: snap.receivedAt }, 200, origin);
}
async function handleCareGet(req, env, origin) {
  if (!readAuthed(req, env)) return json({ error: "unauthorized" }, 401, origin);
  if (!env.WISHES_BUCKET) return json({ error: "store not configured" }, 503, origin);
  const got = await env.WISHES_BUCKET.get(CARE_KEY);
  if (!got) return json({ snapshot: null }, 200, origin);
  try { return json({ snapshot: await got.json() }, 200, origin); }
  catch { return json({ snapshot: null }, 200, origin); }
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    // Wish inbox routes (read/delete are token-protected, no origin needed)
    if (url.pathname === "/wish" && req.method === "POST") {
      if (origin && origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
      return handleWishPost(req, env, origin);
    }
    if (url.pathname === "/pinball/scores" && (req.method === "GET" || req.method === "POST")) {
      if (origin && origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
      return handlePinball(req, env, origin);
    }
    if (url.pathname === "/pinball/scores" && req.method === "DELETE")
      return handlePinballDelete(req, env, origin);
    if (url.pathname === "/care-status" && req.method === "POST") {
      if (origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
      return handleCarePost(req, env, origin);
    }
    if (url.pathname === "/care-status" && req.method === "GET")
      return handleCareGet(req, env, origin);
    if (url.pathname === "/wishes" && req.method === "GET")
      return handleWishesGet(req, env, origin, url);
    if (url.pathname === "/wish" && req.method === "DELETE")
      return handleWishDelete(req, env, origin, url);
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
        const avoidWishes = (Array.isArray(body.avoidWishes) ? body.avoidWishes : [])
          .slice(0, 8).map((t) => String(t).slice(0, 80)).join(" | ");
        const briefing = String((body.state && body.state.briefing) || "").slice(0, 1100);
        const system =
          "Write a tiny thoughtful conversation between two villagers in a cute farming town. AI is reserved for meaningful talk: a real need, a problem to solve, something that needs changing, an event, or an idea the town truly needs — not small talk. " +
          NAME[a] + ": " + PERSONALITY[a] + " " + NAME[b] + ": " + PERSONALITY[b] +
          " Context: " + String(body.context || "greeting") +
          ". Talk specifically and thoughtfully about " + String(body.topic || "what the town needs").slice(0, 60) +
          " — be concrete about what is needed or should change and why; generic pleasantries are not enough. " +
          "NEVER repeat earlier conversations. Avoid these recent topics: " + (avoidTopics || "none") +
          ". Do not reuse or paraphrase these recent lines: " + (avoidLines || "none") +
          (body.retry ? ". Your last try repeated a line — say something completely different." : "") +
          " Greenhaven is a real distant town they trade with but can never visit: goods left at the Town Sell Stall are picked up by the Greenhaven truck at about midnight and paid into bank accounts, then wallets, by 6 AM. Mention Greenhaven only in that true way. Never invent other place names, orders, letters, suppliers or deliveries." +
          (briefing ? ". Town briefing (real facts from the town needs diary — ground everything you say in these, cite the reason plainly, and never wish for something the town already has): " + briefing : "") +
          (body.wish ? ". IMPORTANT: exactly one of the 4 lines MUST be a wish in exactly this shape: <name>: I wish our town had <one specific thing> — naming something specific the town is missing — pick the ONE thing that would help most with the struggles in the briefing (or a joyful idea if there are none), specific and in character; the other may warmly agree or gently disagree about priority or cost, like real neighbours." : "") +
          (avoidWishes ? ". Do not wish about these again, they were wished recently: " + avoidWishes : "") +
          (briefing ? "" : ". Town state: " + JSON.stringify(body.state || {}).slice(0, 140)) +
          ". Friendship bond: " + (body.bond ?? "n/a") +
          ". Output ONLY 4 lines, alternating speakers, format exactly:\n" +
          a + ": <line>\n" + b + ": <line>\n" + a + ": <line>\n" + b + ": <line>\n" +
          "Each line VERY short: max 70 characters, warm, in character, occasional emoji, fresh wording every time. All 4 lines must fit.";
        const est = estimateNeurons(system.length + 30, 96);
        if (!reserve({ [a]: Math.ceil(est / 2), [b]: Math.ceil(est / 2) }))
          return json({ error: "daily AI budget reached" }, 429, origin);
        const text = await ai(env, system, [{ role: "user", content: "Write the conversation now." }], 96);
        const lines = text.split("\n").map((l) => {
          const m = l.match(/^\s*(chu|mochi|clover|pip|bramble|penny|juniper)\s*:\s*(.+)$/i);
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
