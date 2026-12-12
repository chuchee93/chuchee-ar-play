# AI chat worker — activation steps

The game ships with scripted dialogue live. AI replies activate once:

1. Nick gets a free Google Gemini API key (aistudio.google.com — Get API key) and provides it via
   Muse secure storage — never pasted in chat or committed.
2. Deploy this worker with the key as a secret:
   `wrangler secret put GEMINI_API_KEY` then `wrangler deploy`
   (worker name suggestion: `chuchee-chat`).
3. Set `CHAT_API_URL` in `../index.html` to the worker URL, bump version,
   publish, verify served copy.

CORS is locked to https://chuchee93.github.io, rate limit 20 req/min/IP,
short in-character replies, model gemini-2.0-flash (Gemini free tier), key sent as x-goog-api-key header.
Any AI failure falls back to scripted dialogue in the game.
