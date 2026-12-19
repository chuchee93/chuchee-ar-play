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
  chu: "Chuchee (Chu), a sweet blue dog girl with floppy ears and a pink flower. Warm, playful, a little lazy, loves her garden, muffins, fetch, and you. Short cute sentences, occasional emoji.",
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
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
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
  // status (you, Dec 15): "new" = fresh wish; "approved" = you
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

// ---- Server-living town (nick, Dec 15): phone is a window ----
// The town save lives in R2 under chuchee-town/<sha256(key)>.json as an
// envelope {rev, updatedAt, lastAppSyncAt, checksum, deviceId, saveText}.
// The key itself is never stored. A heartbeat (cron + opportunistic)
// advances only safe clockwork — Greenhaven 1 AM pickup + 6 AM
// deposit, exactly-once by ledger state — while the app is away.
// Open app always wins: heartbeat skips towns synced <10 min ago, and
// a conflicting app push rebases onto the server rev.
const TOWN_PREFIX = "chuchee-town/";
const TOWN_INDEX = TOWN_PREFIX + "index.json";
const townHits = new Map();
function townRateLimited(ip) {
  const t = Date.now();
  const arr = (townHits.get(ip) || []).filter((x) => t - x < 60000);
  arr.push(t); townHits.set(ip, arr);
  return arr.length > 30;
}
async function sha256Hex(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function townHash(req) {
  const auth = req.headers.get("Authorization") || "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[A-Za-z0-9-]{32,128}$/.test(key)) return null;
  return sha256Hex(key.replace(/-/g, "").toLowerCase());
}
async function townLoad(env, hash) {
  try {
    const o = await env.WISHES_BUCKET.get(TOWN_PREFIX + hash + ".json");
    if (!o) return null;
    return await o.json();
  } catch { return null; }
}
async function townIndexUpdate(env, hash, add) {
  try {
    let idx = { hashes: [] };
    const o = await env.WISHES_BUCKET.get(TOWN_INDEX);
    if (o) idx = await o.json();
    idx.hashes = Array.isArray(idx.hashes) ? idx.hashes : [];
    if (add && !idx.hashes.includes(hash)) idx.hashes.push(hash);
    if (!add) idx.hashes = idx.hashes.filter(h => h !== hash);
    idx.hashes = idx.hashes.slice(0, 20);
    await env.WISHES_BUCKET.put(TOWN_INDEX, JSON.stringify(idx),
      { httpMetadata: { contentType: "application/json" } });
  } catch { /* index is best-effort; town object is the truth */ }
}
async function handleTown(req, env, origin) {
  if (!env.WISHES_BUCKET) return json({ error: "town store not configured" }, 503, origin);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  if (townRateLimited(ip)) return json({ error: "slow down a little" }, 429, origin);
  const hash = await townHash(req);
  if (!hash) return json({ error: "town key required" }, 401, origin);
  const key = TOWN_PREFIX + hash + ".json";
  if (req.method === "GET") {
    const envlp = await townLoad(env, hash);
    if (!envlp) return json({ error: "no town for this key" }, 404, origin);
    return json(envlp, 200, origin);
  }
  if (req.method === "DELETE") {
    await env.WISHES_BUCKET.delete(key);
    await env.WISHES_BUCKET.delete(TOWN_PREFIX + hash + ".bak.json");
    await townIndexUpdate(env, hash, false);
    return json({ ok: true }, 200, origin);
  }
  if (req.method !== "PUT") return json({ error: "GET, PUT or DELETE" }, 405, origin);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const saveText = String(body.saveText || "");
  if (!saveText || saveText.length > 2000000)
    return json({ error: "save missing or too large" }, 400, origin);
  const checksum = await sha256Hex(saveText);
  if (checksum !== String(body.checksum || ""))
    return json({ error: "checksum mismatch" }, 400, origin);
  let parsed;
  try { parsed = JSON.parse(saveText); } catch { return json({ error: "save is not json" }, 400, origin); }
  if (!parsed || !parsed.needs) return json({ error: "save shape not recognised" }, 400, origin);
  const cur = await townLoad(env, hash);
  const baseRev = Math.floor(Number(body.baseRev) || 0);
  if (cur && baseRev !== cur.rev)
    return json({ error: "stale base revision", rev: cur.rev, updatedAt: cur.updatedAt }, 409, origin);
  if (!cur && baseRev !== 0)
    return json({ error: "stale base revision", rev: 0 }, 409, origin);
  if (cur) await env.WISHES_BUCKET.put(TOWN_PREFIX + hash + ".bak.json",
    JSON.stringify(cur), { httpMetadata: { contentType: "application/json" } });
  const envlp = {
    rev: (cur ? cur.rev : 0) + 1,
    updatedAt: Date.now(),
    lastAppSyncAt: Date.now(),
    checksum,
    deviceId: String(body.deviceId || "").slice(0, 40),
    saveText,
  };
  await env.WISHES_BUCKET.put(key, JSON.stringify(envlp),
    { httpMetadata: { contentType: "application/json" } });
  if (!cur) await townIndexUpdate(env, hash, true);
  return json({ ok: true, rev: envlp.rev, checksum, updatedAt: envlp.updatedAt }, 200, origin);
}
// Eastern clock for the heartbeat (DST-safe via Intl, same as game)
function etNowParts(t = Date.now()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "numeric", minute: "numeric",
    second: "numeric", month: "numeric",
    day: "numeric", year: "numeric", hour12: false,
  }).formatToParts(new Date(t))) p[x.type] = +x.value;
  p.dayStr = p.year + "-" + p.month + "-" + p.day;
  return p;
}
// Most recent 1:00 AM ET instant <= t (the pickup cutoff).
function etCutoffMs(t = Date.now()) {
  const p = etNowParts(t);
  let guess = Date.UTC(p.year, p.month - 1, p.day, 6, 0, 0);
  for (let i = 0; i < 2; i++) {
    const q = etNowParts(guess);
    guess -= (((q.hour % 24) - 1) * 3600 + q.minute * 60 + q.second) * 1000;
  }
  if (guess > t) guess -= 864e5;
  return guess;
}
const GH_NAMES = { chu: "Chu", mochi: "Mochi", clover: "Clover", pip: "Pip",
  bramble: "Bramble", penny: "Penny", juniper: "Juniper" };
// Mirror of the game's earnCoins+bankAutoRepay, minus sound/UI.
function serverEarn(S, who, amount, label, dayStr) {
  const o = who === "chu" ? S : (S.villagers || {})[who];
  if (!o) return;
  o.coins = (o.coins || 0) + amount;
  o.ledger = o.ledger || { earned: 0, spent: 0, entries: [] };
  o.ledger.earned += amount;
  o.ledger.entries.unshift({ day: dayStr, kind: "earn", amount, label });
  o.ledger.entries = o.ledger.entries.slice(0, 24);
  const acct = S.bank && S.bank[who];
  if (acct && acct.debt > 0) {
    const pay = Math.min(acct.debt, Math.floor(amount / 2), Math.max(0, o.coins - 10));
    if (pay > 0) {
      o.coins -= pay; acct.debt -= pay; acct.repaid = (acct.repaid || 0) + pay;
      o.ledger.entries.unshift({ day: dayStr, kind: "repay", amount: pay,
        label: "Loan repayment from earnings" });
      o.ledger.entries = o.ledger.entries.slice(0, 24);
    }
  }
}
// Greenhaven clockwork on a stored save. Same rules as the game:
// Bramwell's 1:00 AM pickup takes lots deposited before the most
// recent 1 AM ET cutoff (goods left after midnight but before
// 1 AM ride that night; goods left after 1 AM wait), exactly once
// per cutoff via lastPickupCutoff — a night already picked up at
// midnight under the old rules still runs at 1 AM for anything
// left since, with no double-pay. Pay transit lots due by 6 AM.
function serverGreenhavenTick(S, t = Date.now()) {
  const p = etNowParts(t), today = p.dayStr, hour = p.hour % 24;
  const g = S.greenhaven;
  if (!g || (!Array.isArray(g.stock) && !Array.isArray(g.transit))) return false;
  g.stock = g.stock || []; g.transit = g.transit || [];
  let changed = false;
  const cutoff = etCutoffMs(t);
  const cutoffDay = etNowParts(cutoff).dayStr;
  const lotReady = (l) => l.at ? l.at < cutoff
    : l.day < cutoffDay || (l.day === cutoffDay && t - cutoff < 2 * 3600e3);
  if (!g.lastPickupCutoff || g.lastPickupCutoff < cutoff) {
    const ready = g.stock.filter(lotReady);
    g.lastPickupCutoff = cutoff; changed = true;
    if (ready.length) {
      g.stock = g.stock.filter(l => !ready.includes(l));
      for (const l of ready)
        g.transit.push({ who: l.who, coins: l.coins, items: l.items, day: l.day, payDay: cutoffDay });
      g.lastPickup = cutoffDay;
      S.log = Array.isArray(S.log) ? S.log : [];
      S.log.unshift({ t, who: [], msg: "🚚 Bramwell stopped at the pickup box at 1 AM and loaded " +
        ready.reduce((s, l) => s + (l.items || 0), 0) + " item(s) for Greenhaven — payment by 6 AM" });
    }
  }
  const due = g.transit.filter(l => l.payDay < today || (l.payDay === today && hour >= 6));
  if (due.length) {
    g.transit = g.transit.filter(l => !due.includes(l));
    const byWho = {};
    for (const l of due) byWho[l.who] = (byWho[l.who] || 0) + l.coins;
    S.log = Array.isArray(S.log) ? S.log : [];
    for (const [who, amt] of Object.entries(byWho)) {
      serverEarn(S, who, amt, "Greenhaven truck deposit (via Paw Bank)", today);
      S.log.unshift({ t, who: [who], kind: who + ":greenhaven-pay",
        msg: "🚚 Greenhaven truck paid " + (GH_NAMES[who] || who) + " 🪙" + amt +
          " — bank deposit landed in their wallet by 6 AM" });
    }
    g.lastPaid = today; changed = true;
  }
  if (changed && Array.isArray(S.log)) S.log = S.log.slice(0, 2000);
  return changed;
}
async function serverCareSnapshot(env, S, t) {
  try {
    const p = etNowParts(t), hour = p.hour % 24;
    const sleeping = hour >= 22 || hour < 6;
    const napping = !sleeping && hour >= 12 && hour < 14;
    const stats = {};
    for (const k of ["hunger", "cleanliness", "energy", "happiness", "health", "bathroom"])
      stats[k] = careNum(S.needs && S.needs[k]);
    await env.WISHES_BUCKET.put(CARE_KEY, JSON.stringify({
      stats, awake: !sleeping && !napping, sleeping, napping,
      room: "", activity: "town living on server",
      version: "server-heartbeat", clientAt: t, receivedAt: t,
      source: "server-heartbeat",
    }), { httpMetadata: { contentType: "application/json" } });
  } catch { /* care snapshot is best-effort */ }
}
let lastHeartbeatAt = 0;
async function townHeartbeat(env, force) {
  const t = Date.now();
  if (!force && t - lastHeartbeatAt < 10 * 60 * 1000) return { skipped: "throttled" };
  lastHeartbeatAt = t;
  if (!env.WISHES_BUCKET) return { skipped: "no bucket" };
  let hashes = [];
  try {
    const o = await env.WISHES_BUCKET.get(TOWN_INDEX);
    if (o) hashes = ((await o.json()).hashes || []).slice(0, 20);
  } catch { return { skipped: "no index" }; }
  const results = [];
  for (const hash of hashes) {
    const envlp = await townLoad(env, hash);
    if (!envlp) continue;
    if (t - (envlp.lastAppSyncAt || 0) < 10 * 60 * 1000) {
      results.push({ hash: hash.slice(0, 8), skipped: "app recently synced" });
      continue;
    }
    let S;
    try { S = JSON.parse(envlp.saveText); } catch { continue; }
    const changed = serverGreenhavenTick(S, t);
    await serverCareSnapshot(env, S, t);
    if (!changed) { results.push({ hash: hash.slice(0, 8), changed: false }); continue; }
    const saveText = JSON.stringify(S);
    const next = { ...envlp, rev: envlp.rev + 1, updatedAt: t,
      checksum: await sha256Hex(saveText), saveText };
    await env.WISHES_BUCKET.put(TOWN_PREFIX + hash + ".bak.json",
      JSON.stringify(envlp), { httpMetadata: { contentType: "application/json" } });
    await env.WISHES_BUCKET.put(TOWN_PREFIX + hash + ".json",
      JSON.stringify(next), { httpMetadata: { contentType: "application/json" } });
    results.push({ hash: hash.slice(0, 8), changed: true, rev: next.rev });
  }
  return { ok: true, results };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(townHeartbeat(env, true));
  },
  async fetch(req, env, ctx) {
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
    if (url.pathname === "/town") {
      if (origin !== ALLOWED_ORIGIN) return json({ error: "origin not allowed" }, 403, origin);
      return handleTown(req, env, origin);
    }
    // Opportunistic heartbeat: any regular game traffic can tick the
    // town clockwork (throttled, lease-guarded) even without cron.
    if (ctx && (url.pathname === "/care-status" || url.pathname === "/wish"))
      ctx.waitUntil(townHeartbeat(env, false).catch(() => {}));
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
          " Greenhaven is a real town south down Route 2 where Bramwell the badger driver, Marigold the goat innkeeper, Rocco the raccoon shopkeeper, Hettie the hedgehog market keeper and Otis the otter mechanic live and work; Pawhaven villagers never walk Route 2. Goods left at the Town Sell Stall are picked up by Bramwell in the Greenhaven truck at 1:00 AM and paid into bank accounts, then wallets, by 6 AM. Mention Greenhaven only in that true way. Never invent other place names, orders, letters, suppliers or deliveries." +
          (briefing ? ". Town briefing (real facts from the town needs diary — ground everything you say in these, cite the reason plainly, and never wish for something the town already has): " + briefing : "") +
          (body.wish ? ". IMPORTANT: exactly one of the 4 lines MUST be a wish, and that line MUST literally begin with the words 'I wish our town had' followed by <one specific thing>, in exactly this shape: <name>: I wish our town had <one specific thing>. Do NOT phrase the wish as 'I think our town needs', 'we need', 'our town needs' or 'would love' — only the literal 'I wish our town had' wording counts — naming something specific the town is missing — pick the ONE thing that would help most with the struggles in the briefing (or a joyful idea if there are none), specific and in character; the other may warmly agree or gently disagree about priority or cost, like real neighbours." : "") +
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
