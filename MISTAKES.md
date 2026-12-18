# MISTAKES.md

Log of mistakes made during development. Check this before every fix.

---

## Intent Layer

### Pattern too broad — `product_search`
- **Pattern:** `\b(show|find|search|look for|looking for|need|want|get me)\b`
- **Problem:** "want" matched "I want to return" as `product_search`
- **Fix:** Updated to `\b(show me|find me|search for|look for|looking for|get me)\b`

### Pattern too broad — `product_info`
- **Pattern:** `\b(detail|spec|feature|info|about|tell me about|what is|describe)\b`
- **Problem:** "what is your grievance policy" matched as `product_info`
- **Status:** Known issue — pattern still too broad

### Learner locked wrong intent
- **Problem:** "return" message classified as `cart_action` by LLM → learner created a pattern for `cart_action`
- **Fix:** When `sub_intent` is present, only run discoverer, NOT learner. Deleted incorrect pattern 10 from DB.

### Multi-group regex pattern from learner
- **Problem:** `learnFromMessage` prompt generated multi-group sequential regex like `\b(my son|he)\b (is starting|needs)\b` which didn't match the original message
- **Fix:** Rewrote extraction prompt to enforce single-group alternation `\b(phrase1|phrase2|phrase3)\b`, added `buildFallbackPattern()`

### Junk intent creation — no dedup
- **Problem:** "return", "refund", "product_return" could become 3 separate auto-discovered intents
- **Fix:** Rewrote `intentDiscoverer.js` — single AI call decides merge vs create; assigns `pipeline_handler` at creation time

---

## Server / Config

### EADDRINUSE port 3001
- **Problem:** Background server still running from previous test
- **Fix:** `lsof -ti :3001 | xargs kill -9 2>/dev/null`

### OpenAI 401 (`sk-your-***here`)
- **Problem:** Server started before connections.js was fully updated to Ollama
- **Fix:** Kill server, complete all file edits, then restart

### Stale module cache (old log messages)
- **Problem:** Server started at an intermediate state during edits — showed "LM Studio offline"
- **Fix:** Full kill + restart after all edits complete

---

## DB

### Vector dimension mismatch
- **Problem:** Switched OpenAI (1536-dim) ↔ Ollama all-minilm (384-dim) — setup.js had wrong dimension
- **Fix:** `all-minilm` = 384-dim; `vector(384)` in setup.js

### `INTENTS` no longer exported from `intentDetection.js`
- **Problem:** `layers.js`, `promptAssembly.js`, and `responseFormatter.js` all imported `INTENTS` — threw `TypeError: Cannot read properties of undefined` after refactor removed the export
- **Fix:** Removed all `INTENTS` imports; replaced every `INTENTS.X` reference with the plain string value (e.g. `'product_recommendation'`). `layers.js` routing now uses `pipeline_handler` from DB dynamically.

---

## Local run (dev.sh work)

### setup.js ignored env DB names / hardcoded old machines
- **Problem:** `scripts/setup.js` hardcoded `mydb`, `shopping_db`, `shopping_vectors`, `shopping_chat`, Redis db 1, port 5433 + user `astrology`, so it couldn't target test DBs or a single local Postgres.
- **Fix:** all read from env (`SHOPPING_DB`, `SHOPPING_VECTOR_URL`, `SHOPPING_MONGO_DB`, `SHOPPING_REDIS_DB`), admin DB = `postgres`.

### Empty DB_PASSWORD replaced by default
- **Problem:** `process.env.DB_PASSWORD || 'strongpassword'` turns an empty (trust-auth) password into a wrong one.
- **Fix:** use `??` in `config/connections.js` and `scripts/setup.js`.

### pgvector column was vector(1536) in setup.js
- **Problem:** all-minilm is 384-dim; inserts would fail (was already logged once, setup.js header still had 1536).
- **Fix:** `vector(384)` in `scripts/setup.js`.

### Redis client never connected at startup
- **Problem:** `index.js` passed an unopened `redisClient` to the chat router; session store silently swallowed "client is closed", so sessions never persisted until `/health` was hit.
- **Fix:** `connectRedis()` at startup in `index.js`.

### chat.html hardcoded `http://localhost:3001`
- **Fix:** `API = location.origin` when served over http; server now serves `chat.html` at `/`.
