# 🛍️ Shopping Assistant — AI-Powered Chat Commerce Backend

A full-stack AI shopping assistant with streaming chat, semantic product search (RAG), intent-based pipeline routing, and a self-learning intent system. Built with Node.js, PostgreSQL, pgvector, MongoDB, Redis, and Ollama (local LLM).

![AI pipeline: intent → context → memory → RAG → product match → prompt → LLM → validation → formatting → feedback](docs/architecture.png)

---

## Features

### Chat
- Real-time streaming responses via SSE (Server-Sent Events)
- Session persistence across page refreshes (Redis + MongoDB)
- Chat history loaded on page init — conversations survive browser refresh
- Typing indicator, product cards, quick-reply option buttons
- Thumbs up/down feedback per message

### Intent System
- Pattern-based fast matching (regex, no LLM needed for common queries)
- LLM fallback for unknown messages
- **Auto-learning**: new intents discovered automatically from user messages
  - AI decides: merge new pattern into existing intent OR create a brand new intent
  - Each intent gets a `pipeline_handler` (chat / product / cart / order / support)
  - Incremental DB reload — only fetches intents added since last load, no full scan
- Admin API to view, test, add patterns and reload intents

### Pipeline Routing
Each message is routed through the correct pipeline based on its intent:

| Handler | Pipeline Layers |
|---------|----------------|
| `product` | Intent → Context → Memory → Knowledge (RAG) → Product Match → LLM → Validate |
| `chat` | Intent → LLM response immediately (no DB product lookup) |
| `cart` | Intent → Context → Memory → LLM |
| `order` | Intent → Context → Memory → LLM |
| `support` | Intent → Context → Memory → LLM |

### Product Catalog
- PostgreSQL `products` table (name, brand, category, price, attributes JSONB, images, tags, SKU)
- Bulk upload via CSV or JSON file — upsert on SKU (safe to re-upload)
- Auto-generates SKU from name+brand if not provided
- Tracks `source_company`, `contact_person`, `upload_notes` per upload batch

### AI Search (pgvector RAG)
- Products embedded with Ollama `all-minilm` (384-dim vectors)
- Stored in pgvector `product_knowledge` table
- Cosine similarity search — retrieves top 5 relevant chunks per query
- Keyword full-text fallback when Ollama is unavailable
- One-click re-embed from the upload UI

### Scope Guard
- Blocks off-topic messages (politics, medical, violence etc.) before they reach the LLM
- Configurable blocked reasons with custom response messages

### Feedback Loop
- Explicit: thumbs up/down per message saved to MongoDB
- Implicit: product click and cart-add engagement signals logged
- Powers future fine-tuning and ranking improvements

---

## How to Control Features

### Control which pipeline a message uses
Every intent in the DB has a `pipeline_handler` column. Change it:
```sql
UPDATE intents SET pipeline_handler = 'support' WHERE name = 'return_policy';
```
Valid values: `chat`, `product`, `cart`, `order`, `support`

### Add a new intent pattern manually
```
POST /admin/intents/patterns
{ "intent": "product_search", "pattern": "\\b(show me|find me)\\b" }
```

### Test a message against the intent system
```
POST /admin/intents/test
{ "message": "I want a baby bottle under 500 rupees" }
```

### Force reload intents from DB
```
POST /admin/intents/reload
```

### Block a new topic
Edit `core/scopeGuard.js` — add to the `BLOCKED_TOPICS` array.

### Change LLM model
Edit `.env.local`:
```
LLM_FAST_MODEL=qwen2.5:1.5b
LLM_STANDARD_MODEL=qwen2.5:1.5b
EMBEDDING_MODEL=all-minilm
```

### Change vector search threshold
Edit `core/knowledgeRetrieval.js`:
```js
const MIN_SCORE = 0.65   // raise to be stricter, lower to be more lenient
const TOP_K = 5          // number of chunks retrieved per query
```

---

## HTML Interface (chat.html)

A single-file chat UI with everything built in.

| Button | What it does |
|--------|-------------|
| **📦 Upload Products** | Opens upload modal — drag-drop CSV/JSON, set company name, bulk upload |
| **🧠 Process for AI Search** | Appears after upload — generates embeddings and stores in pgvector |
| **⚡ Status** | Shows live DB connection health (Postgres, pgvector, MongoDB, Redis) |
| **⊘ Clear** | Clears the current chat view |
| **☰ Sidebar** | Session list and new session button |
| **↩ Upload Another** | Resets upload modal to upload a second batch |

### Chat behavior
- Sends messages to `POST /chat/message/stream` by default (SSE streaming)
- Shows product cards inline when the pipeline returns products
- Shows quick-reply option buttons for guided shopping flows
- Loads last 50 messages from `GET /chat/history` on page load

---

## API Endpoints

### Chat
| Method | Path | Description |
|--------|------|-------------|
| GET | `/chat/session` | Create or resume a session |
| POST | `/chat/message` | Send message, get full response |
| POST | `/chat/message/stream` | Send message, stream tokens via SSE |
| GET | `/chat/history` | Fetch chat history for a session |
| POST | `/chat/feedback` | Save thumbs up/down |
| POST | `/chat/engagement` | Log product click / cart add |

### Products
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/products/upload` | Bulk upload products (CSV or JSON) |
| POST | `/api/products/embed` | Generate embeddings → store in pgvector |
| POST | `/products/ingest` | Scrape products from the web by schema |

### Admin
| Method | Path | Description |
|--------|------|-------------|
| GET | `/admin/intents` | List all intents with hit counts |
| GET | `/admin/intents/patterns` | List all patterns |
| POST | `/admin/intents/patterns` | Add a pattern to an intent |
| POST | `/admin/intents/test` | Test a message against the pattern system |
| POST | `/admin/intents/reload` | Force reload intents from DB |

### Health
| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Check all DB + LLM connections |

---

## Setup

### Quick start (local, one command)
```bash
brew install postgresql@15 redis ollama   # + mongodb-community (mongodb/brew tap) + pgvector, once
ollama pull all-minilm && ollama pull qwen2.5:1.5b
./dev.sh          # starts redis + mongodb, creates DBs, runs setup, starts server, prints the URL
./dev.sh test     # offline smoke test with a fake LLM (separate *_test DBs)
./dev.sh status   # what is running
./dev.sh stop     # stops server + redis + mongodb (postgres is left running)
```
Open the printed URL (http://localhost:3001/). Config: `.env.local` (auto-created from `.env.example`).

### Prerequisites
- Node.js 18+
- PostgreSQL (port 5432) — `shopping_db`
- PostgreSQL + pgvector (port 5433) — `shopping_vectors`
- MongoDB Atlas or local
- Redis (local)
- Ollama running locally with `qwen2.5:1.5b` and `all-minilm`

### Install
```bash
npm install
```

### Configure
Create `.env.local`:
```
DB_HOST=127.0.0.1
DB_PORT=5432
DB_USER=your_user
DB_PASSWORD=your_password
SHOPPING_DB=shopping_db

SHOPPING_VECTOR_URL=postgresql://user:pass@localhost:5433/shopping_vectors

MONGODB=mongodb+srv://...
SHOPPING_MONGO_DB=shopping_chat

REDIS_URL=redis://127.0.0.1:6379
SHOPPING_REDIS_DB=1

OLLAMA_BASE_URL=http://localhost:11434/v1
LLM_FAST_MODEL=qwen2.5:1.5b
LLM_STANDARD_MODEL=qwen2.5:1.5b
EMBEDDING_MODEL=all-minilm
```

### Initialize DB
```bash
node scripts/setup.js
```

### Run
```bash
npm start
```

Open `chat.html` in a browser (use Live Server or any static server).

---

## Project Structure

```
index.js              — Express server, route registration, pipeline wiring
layers.js             — Pipeline orchestrator (routes by pipeline_handler)
chat.html             — Single-file chat UI

core/
  intentDetection.js  — Pattern match → LLM fallback → returns intent + pipeline_handler
  intentLoader.js     — Loads intents from DB, incremental merge, 5-min TTL cache
  intentDiscoverer.js — Auto-discovers new intents (merge vs create decision)
  intentLearner.js    — Learns regex patterns from new messages
  contextExtraction.js— Extracts product filters from message (category, price, brand)
  productMatcher.js   — Queries PostgreSQL products table
  knowledgeRetrieval.js — pgvector RAG search
  memoryRetrieval.js  — MongoDB conversation memory
  promptAssembly.js   — Builds LLM system prompt + message array
  llmRouter.js        — Calls Ollama (streaming + non-streaming)
  responseFormatter.js— Formats LLM output into { message, products, options }
  responseValidator.js— Validates response before saving
  sessionManager.js   — Redis session load/save
  scopeGuard.js       — Blocks off-topic messages
  feedbackLoop.js     — Saves feedback + engagement signals

routes/
  adminIntents.js     — /admin/intents endpoints
  productUpload.js    — /api/products/upload
  productEmbed.js     — /api/products/embed (pgvector)

chat-module/          — Reusable chat router (plug into any project)
  index.js            — Express router factory
  session.js          — Redis/memory session store
  history.js          — MongoDB message history store

products/
  scraper.js          — Tavily + OpenAI web scraper
  ingest.js           — Scrape → extract → store pipeline

config/
  connections.js      — All DB + LLM connections

scripts/
  setup.js            — Creates all tables, indexes, seeds intents
```
