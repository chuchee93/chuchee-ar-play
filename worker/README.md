# AI chat worker — Cloudflare Workers AI

No external API key. The worker uses the Workers AI binding (`env.AI`,
model `@cf/meta/llama-3.1-8b-instruct`, free tier) on nick's Cloudflare
account. Groq signup errored and Gemini wanted billing info, so both were
dropped.

Deploy (either way):
- `wrangler deploy` from this folder (uses `wrangler.toml` with `[ai] binding = "AI"`), or
- the custom.cloudflare helper with `--ai-binding AI`.

Then set `CHAT_API_URL` in `../index.html` to the worker URL, bump version,
publish, verify served copy.

CORS locked to https://chuchee93.github.io, rate limit 20 req/min/IP,
short in-character replies. Any AI failure falls back to scripted dialogue.

## Wish inbox (v1.18.0)
`POST /wish` (game, origin-locked, rate-limited) stores 💡 wish entries in
R2 (`WISHES_BUCKET`, existing snackdash-menu bucket, `chuchee-wishes/`
prefix — KV namespace creation is blocked by the API token's scope).
`GET /wishes?since=<ms>` and `DELETE /wish?key=` require
`Authorization: Bearer <WISH_READ_TOKEN>` (plain_text binding set at deploy;
token kept privately at ~/workspace/chuchee-ar-play-wishes/read-token.txt,
never in game code). Cron `chuchee-wish-inbox-daily` (~10am ET) reports new
wishes to nick for approval; nothing is built without his OK.
