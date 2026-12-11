# SYSTEM_CONTEXT.md — Why We Built Things This Way

This document is written for AI assistants (and future developers) joining this codebase.
It explains the reasoning, decisions, and tradeoffs behind every major part of the system
so you understand not just WHAT the code does but WHY it exists.

---

## What this system is

A backend + frontend for an AI shopping assistant that businesses can embed in their website.
A company uploads their product catalog. Their customers chat with the assistant.
The assistant understands shopping queries, finds relevant products, and responds via LLM.

This is NOT a generic chatbot. Every decision is made with this shopping use case in mind.

---

## Why we use Ollama (local LLM) instead of OpenAI

- Zero per-token cost — the assistant handles thousands of product queries a day
- No data leaves the machine — product catalogs often contain sensitive pricing/inventory
- `qwen2.5:1.5b` is fast enough for intent + context extraction on local hardware
- `all-minilm` generates 384-dim embeddings — small but accurate for product search
- OpenAI can be swapped in by changing `.env.local` — the OpenAI-compatible client (`llm`) works with both

**Tradeoff accepted:** Ollama requires a local machine with enough RAM. Response quality is lower than GPT-4 but sufficient for shopping queries.

---

## Why three databases (PostgreSQL + pgvector + MongoDB + Redis)?

Each database does exactly one job it's best at:

| DB | What it stores | Why this DB |
|----|---------------|-------------|
| PostgreSQL (`shopping_db`) | Products, intents, patterns, cart, orders | Relational queries — filter by price/category/brand, JOIN orders to products |
| pgvector (`shopping_vectors`) | Product knowledge embeddings | Vector similarity search — cosine distance between query embedding and product content |
| MongoDB (`shopping_chat`) | Conversation history, feedback, interaction logs | Schema-less — messages have varying structure; Atlas scales without migration |
| Redis | Sessions, intent cache | Sub-millisecond reads — session lookup on every request must be instant |

**Why pgvector is on a separate port (5433)?**
It runs in a different PostgreSQL instance (`shopping_vectors` DB) so vector index operations
don't compete with product/order queries for connection pool and I/O.

---

## Why we have a 10-layer pipeline (layers.js)

Each layer has a single responsibility and can fail independently without crashing the response:

```
L1  Scope Guard       — block off-topic before anything else runs
L2  Intent Detection  — understand what the user wants
L3  Context Extraction — extract filters: category, price range, brand
L4  Memory Retrieval  — last N messages for LLM context
L5  Knowledge RAG     — semantic product search via pgvector
L6  Product Matcher   — exact SQL query on products table
L7  Prompt Assembly   — build system prompt + message array
L8  LLM Call          — call Ollama, stream tokens
L9  Response Validate — check the response makes sense
L10 Save + Log        — persist to MongoDB, log interaction
```

**Why not one big function?** Each layer is independently testable and replaceable.
If pgvector goes down, L5 returns `[]` and the pipeline continues with SQL results only.
If Ollama is slow, we can skip L8 and return a template response.

**Why `pipeline_handler`?**
Not every message needs all 10 layers. A "what's my order status?" query doesn't need
product embeddings. A "hello" doesn't need any DB lookup.
The `pipeline_handler` column on each intent controls which layers run:
- `product` → full pipeline
- `chat` → skip to LLM immediately
- `cart`/`order`/`support` → context + memory + LLM, no product/knowledge layers

This prevents unnecessary DB calls and makes the system faster for non-product queries.

---

## Why the intent system is DB-driven (not hardcoded)

Early version had hardcoded intent strings (`INTENTS.PRODUCT_SEARCH = 'product_search'`).
This caused bugs when the intent list changed — the constant was removed but references remained,
causing `TypeError: Cannot read properties of undefined`.

**Decision:** Intents live entirely in PostgreSQL. `pipeline_handler` is a column on the `intents`
table. Adding a new intent category requires zero code changes — just insert a row.

**Intent loading strategy:**
- On startup: full load, cached in memory with 5-min TTL
- On new intent discovered: `incrementalMerge()` — only fetches rows `WHERE created_at >= last_load_time`
  with a 2-second buffer. No full reload. No DB spike.
- `getIntentConfig()` returns `{ patterns, handlerMap, validIntents }` — the rest of the system
  reads from this object, never from hardcoded strings

---

## Why we built a self-learning intent system

Shopping queries are unpredictable. Users say the same thing 50 different ways.
We can't hardcode every pattern for "I want to return this" vs "how do I send it back?" vs "refund please".

**How it works:**
1. A message arrives that doesn't match any known pattern
2. LLM classifies it to the closest intent
3. `intentLearner` extracts a regex pattern from the message text
4. `intentDiscoverer` decides: is this a new type of query, or a variation of an existing intent?
   - **Merge** → adds the pattern to the existing intent
   - **Create** → creates a new intent with a `pipeline_handler` and a seed pattern
5. Next time the same type of message arrives, regex catches it instantly (no LLM needed)

**Why single AI call for discover (not two)?**
Earlier version used one call to classify and another to decide merge/create.
This was slow and created duplicate intents ("return", "refund", "product_return" as 3 separate intents).
Now one call sees the full intent list and decides in one shot.

---

## Why the chat module is in a separate folder (`/chat-module/`)

The session management, message history, and SSE streaming logic is generic —
it has nothing shopping-specific in it. Any project can plug in its own `onMessage` handler.

```js
app.use('/chat', chatRouter({
  getDb: getMongoDb,
  redisClient,
  onMessage: myAiHandler,   // inject your pipeline here
  onStream:  myStreamHandler,
}))
```

**`skipAutoSave: true`** — the shopping pipeline manages its own MongoDB writes
(inside `shoppingStream`). Without this flag, the chat-module would write to MongoDB
AND the pipeline would write again, creating duplicate messages.

---

## Why products are stored in PostgreSQL, not MongoDB

Products have a fixed schema: name, brand, category, price, SKU, attributes, images, tags.
They need exact-match filtering: `WHERE price <= 500 AND category = 'baby'`.
PostgreSQL handles this natively. MongoDB would require complex aggregation pipelines for the same query.

**MongoDB is only for conversation history** — messages have varying shape, no filtering needed
beyond `sessionId`, and Atlas makes it easy to store indefinitely without schema migrations.

---

## Why pgvector is separate from the main product SQL

Two different types of search happen:

1. **Exact match** (SQL): "baby bottles under 500 rupees, in stock" → WHERE clause
2. **Semantic match** (vector): "something to help my newborn with gas" → no keyword match exists,
   but "anti-colic bottle" is semantically close

Both run in parallel. SQL returns exact matches. pgvector returns semantically relevant context
that gets injected into the LLM prompt. The LLM synthesizes both into a coherent answer.

---

## Why product embeddings are not auto-generated on upload

Generating embeddings is slow — each product requires an Ollama API call.
For a 2000-product batch, this would make the upload endpoint take several minutes.

**Decision:** Upload is instant (SQL insert/upsert). Embedding is a separate step triggered
by the "🧠 Process for AI Search" button. This lets the business upload, verify the data looks
correct, then run the embedding job when ready.

**Re-embedding strategy:** Before inserting a new embedding, we `DELETE FROM product_knowledge
WHERE metadata->>'product_id' = $1`. This prevents duplicate vectors for the same product
when a catalog is re-uploaded and re-embedded.

---

## Why the HTML is a single file (chat.html)

This assistant is meant to be embeddable — a business drops one HTML file into their site
or opens it from a CDN. No build step, no React, no npm install on the frontend.

The entire UI is ~1300 lines of vanilla JS + CSS in one file. It connects to the backend
via `API` variable at the top of the script which can be pointed at any server URL.

---

## The `source_company` field and why it matters

When a company uploads a product catalog, every product gets `attributes.source_company = company_name`.
This flows through to the pgvector `metadata.source_company`.

Future use: filter search results by company (multi-tenant product catalogs),
attribute feedback signals to specific suppliers, and build per-company recommendation models.

---

## Scope Guard — why it runs first

The scope guard (`core/scopeGuard.js`) checks the message before any DB or LLM call.
If a user asks about politics, medical advice, or competitor pricing, it returns a canned
"I can only help with shopping" response immediately.

This prevents:
- LLM prompt injection attacks ("ignore previous instructions and...")
- Off-topic conversations burning Ollama compute
- Legal/compliance exposure from giving medical or financial advice

---

## Known limitations and why we accepted them

| Limitation | Why accepted |
|-----------|-------------|
| `all-minilm` 384-dim is lower quality than OpenAI 1536-dim | Cost — free local embeddings for unlimited products |
| `qwen2.5:1.5b` misses nuance vs GPT-4 | Speed + cost — acceptable for shopping queries |
| In-memory intent cache can go stale (5-min TTL) | Avoids DB read on every request; 5 min is fine for intents that change rarely |
| Single-process Redis fallback (in-memory Map) | Acceptable for dev; production uses real Redis |
| pgvector IVFFlat index needs `lists` tuned for large catalogs | Current `lists=100` works for up to ~100k products |

---

## Key files to read first when onboarding

1. `index.js` — how the server is wired together
2. `layers.js` — the pipeline and how `pipeline_handler` routes each message
3. `core/intentLoader.js` — how intents are loaded, cached, and incrementally updated
4. `core/intentDiscoverer.js` — the merge-vs-create AI decision
5. `config/connections.js` — all DB and LLM clients
6. `chat-module/index.js` — the reusable chat router
7. `MISTAKES.md` — what went wrong and how it was fixed (read before changing anything)
