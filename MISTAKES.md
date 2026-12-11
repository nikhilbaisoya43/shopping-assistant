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
