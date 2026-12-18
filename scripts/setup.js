/**
 * scripts/setup.js
 * One-time setup script — creates dedicated databases + all tables/collections
 * for the Shopping Assistant across all 4 database systems.
 *
 * Run once:  node scripts/setup.js
 *
 * What it creates:
 *  ┌─────────────────────────────────────────────────────────────────┐
 *  │  PostgreSQL  (port 5432) → new DB: shopping_db                  │
 *  │    tables: users, products, orders, cart, cart_items            │
 *  ├─────────────────────────────────────────────────────────────────┤
 *  │  pgvector    (port 5433) → new DB: shopping_vectors             │
 *  │    table:  product_knowledge (with vector(384) column)         │
 *  ├─────────────────────────────────────────────────────────────────┤
 *  │  MongoDB     (Atlas)     → new DB: shopping_chat                │
 *  │    collections: conversations, interactions, feedback,          │
 *  │                 product_clicks  (with indexes)                  │
 *  ├─────────────────────────────────────────────────────────────────┤
 *  │  Redis       (local)     → DB index 1  (shopping namespace)     │
 *  │    no setup needed — just validates connection                  │
 *  └─────────────────────────────────────────────────────────────────┘
 */

require('dotenv').config({ path: '.env.local' })

const { Client, Pool } = require('pg')
const { MongoClient }  = require('mongodb')
const { createClient } = require('redis')

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SHOP_DB = process.env.SHOPPING_DB || 'shopping_db'

function log(db, msg)   { console.log(`  [${db}] ${msg}`) }
function ok(db, msg)    { console.log(`  ✓ [${db}] ${msg}`) }
function fail(db, msg)  { console.error(`  ✗ [${db}] ${msg}`) }
function header(title)  { console.log(`\n${'─'.repeat(60)}\n  ${title}\n${'─'.repeat(60)}`) }

// ─── 1. PostgreSQL — create shopping_db + all tables ─────────────────────────

async function setupPostgres() {
  header('PostgreSQL  →  shopping_db  (port 5432)')

  // Connect to the existing 'mydb' to run CREATE DATABASE
  const admin = new Client({
    host:     process.env.DB_HOST     || '127.0.0.1',
    port:     parseInt(process.env.DB_PORT) || 5432,
    database: process.env.DB_ADMIN_DB || 'postgres',   // always-present DB as entry point
    user:     process.env.DB_USER     || process.env.USER || 'postgres',
    password: process.env.DB_PASSWORD ?? 'strongpassword',
    ssl: false,
  })

  try {
    await admin.connect()
    log('PG', 'Connected to admin DB')

    // Create shopping_db if it doesn't exist
    const exists = await admin.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`, [SHOP_DB]
    )
    if (exists.rows.length === 0) {
      await admin.query(`CREATE DATABASE "${SHOP_DB}"`)
      ok('PG', 'Created database: shopping_db')
    } else {
      ok('PG', 'Database shopping_db already exists — skipping create')
    }
  } finally {
    await admin.end()
  }

  // Now connect to shopping_db to create tables
  const pool = new Pool({
    host:     process.env.DB_HOST     || '127.0.0.1',
    port:     parseInt(process.env.DB_PORT) || 5432,
    database: SHOP_DB,
    user:     process.env.DB_USER     || process.env.USER || 'postgres',
    password: process.env.DB_PASSWORD ?? 'strongpassword',
    ssl: false,
  })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    // ── users ──────────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id            SERIAL PRIMARY KEY,
        name          TEXT,
        email         TEXT UNIQUE,
        phone         TEXT,
        preferences   JSONB  DEFAULT '{}',
        cart_id       INTEGER,
        created_at    TIMESTAMP DEFAULT NOW(),
        updated_at    TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: users')

    // ── products ───────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS products (
        id            SERIAL PRIMARY KEY,
        name          TEXT NOT NULL,
        description   TEXT,
        category      TEXT,
        sub_category  TEXT,
        brand         TEXT,
        sku           TEXT UNIQUE,
        price         NUMERIC(10,2) NOT NULL,
        currency      TEXT          DEFAULT 'INR',
        attributes    JSONB         DEFAULT '{}',
        images        TEXT[]        DEFAULT '{}',
        tags          TEXT[]        DEFAULT '{}',
        in_stock      BOOLEAN       DEFAULT true,
        stock_qty     INTEGER       DEFAULT 0,
        rating        NUMERIC(3,2),
        review_count  INTEGER       DEFAULT 0,
        source_url    TEXT,
        scraped_at    TIMESTAMP,
        created_at    TIMESTAMP     DEFAULT NOW(),
        updated_at    TIMESTAMP     DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: products')

    // Migration: add scraping columns to existing tables (safe to run repeatedly)
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS source_url TEXT`)
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS scraped_at TIMESTAMP`)
    ok('PG', 'Migration: source_url, scraped_at columns ensured')

    // ── orders ─────────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id             SERIAL PRIMARY KEY,
        user_id        INTEGER REFERENCES users(id),
        status         TEXT    DEFAULT 'pending',
        total_amount   NUMERIC(10,2),
        currency       TEXT    DEFAULT 'INR',
        shipping_addr  JSONB   DEFAULT '{}',
        payment_info   JSONB   DEFAULT '{}',
        created_at     TIMESTAMP DEFAULT NOW(),
        updated_at     TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: orders')

    // ── order_items ────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS order_items (
        id          SERIAL PRIMARY KEY,
        order_id    INTEGER REFERENCES orders(id),
        product_id  INTEGER REFERENCES products(id),
        quantity    INTEGER NOT NULL,
        unit_price  NUMERIC(10,2),
        subtotal    NUMERIC(10,2)
      )
    `)
    ok('PG', 'Table: order_items')

    // ── cart ───────────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS cart (
        id          SERIAL PRIMARY KEY,
        user_id     INTEGER REFERENCES users(id),
        session_id  TEXT,
        created_at  TIMESTAMP DEFAULT NOW(),
        updated_at  TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: cart')

    // ── cart_items ─────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS cart_items (
        id          SERIAL PRIMARY KEY,
        cart_id     INTEGER REFERENCES cart(id) ON DELETE CASCADE,
        product_id  INTEGER REFERENCES products(id),
        quantity    INTEGER DEFAULT 1,
        added_at    TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: cart_items')

    // ── Indexes ────────────────────────────────────────────────────────────────
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_category ON products(category)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_brand    ON products(brand)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_price    ON products(price)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_stock    ON products(in_stock)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_user       ON orders(user_id)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_cart_user         ON cart(user_id)`)
    // Full-text search on product name + description (powers keyword search)
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_products_fts
      ON products USING gin(to_tsvector('english', name || ' ' || COALESCE(description, '')))
    `)
    // GIN index on tags array (powers tag-based filtering)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_tags ON products USING gin(tags)`)
    ok('PG', 'Indexes created on products, orders, cart')

    // ── intents ────────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS intents (
        id               SERIAL PRIMARY KEY,
        name             TEXT UNIQUE NOT NULL,
        description      TEXT,
        examples         TEXT[]    DEFAULT '{}',
        source           TEXT      DEFAULT 'seeded',
        pipeline_handler TEXT      DEFAULT 'product',
        active           BOOLEAN   DEFAULT true,
        created_at       TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: intents')

    // ── intent_patterns ────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS intent_patterns (
        id          SERIAL  PRIMARY KEY,
        intent_name TEXT    REFERENCES intents(name) ON DELETE CASCADE,
        pattern     TEXT    NOT NULL,
        confidence  NUMERIC(3,2) DEFAULT 0.80,
        priority    INTEGER DEFAULT 0,
        hit_count   INTEGER DEFAULT 0,
        active      BOOLEAN DEFAULT true,
        source      TEXT    DEFAULT 'manual',
        note        TEXT,
        created_at  TIMESTAMP DEFAULT NOW()
      )
    `)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_intent_patterns_intent ON intent_patterns(intent_name)`)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_intent_patterns_active ON intent_patterns(active, priority DESC)`)
    await client.query(`ALTER TABLE intent_patterns ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'manual'`)
    await client.query(`ALTER TABLE intents ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'seeded'`)
    await client.query(`ALTER TABLE intents ADD COLUMN IF NOT EXISTS pipeline_handler TEXT DEFAULT 'product'`)
    ok('PG', 'Table: intent_patterns')

    // ── system_prompts ─────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_prompts (
        id         SERIAL PRIMARY KEY,
        key        TEXT UNIQUE NOT NULL,
        prompt     TEXT NOT NULL,
        version    INTEGER   DEFAULT 1,
        active     BOOLEAN   DEFAULT true,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('PG', 'Table: system_prompts')

    // ── Seed intents (idempotent) ──────────────────────────────────────────────
    // [name, description, examples, pipeline_handler]
    const intentSeeds = [
      ['product_recommendation', 'User wants suggestions or best picks',           ['recommend me a laptop', 'best phone under 10000', 'which one should I buy'], 'product'],
      ['product_search',         'User is searching for a specific product',       ['show me Nike shoes', 'find baby bottles', 'I need a water purifier'],         'product'],
      ['price_inquiry',          'User asking about price or budget',              ['how much is iPhone 15', 'cheapest laptop', 'under 500 rupees'],                'product'],
      ['comparison',             'User wants to compare two or more products',     ['compare A vs B', 'difference between Samsung and Redmi'],                     'product'],
      ['product_info',           'User wants specs or details of a product',       ['specs of OnePlus 12', 'tell me about this bottle', 'what is the material'],   'product'],
      ['cart_action',            'User wants to add/remove/view cart',             ['add to cart', 'remove from cart', 'show my cart'],                            'cart'],
      ['order_status',           'User asking about an order or delivery',         ['where is my order', 'track my delivery', 'order status'],                     'order'],
      ['general_chat',           'Greetings, thanks, or off-topic messages',       ['hi', 'hello', 'thanks', 'bye'],                                               'chat'],
    ]
    for (const [name, description, examples, pipeline_handler] of intentSeeds) {
      await client.query(
        `INSERT INTO intents (name, description, examples, pipeline_handler)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET pipeline_handler = EXCLUDED.pipeline_handler`,
        [name, description, examples, pipeline_handler]
      )
    }
    ok('PG', 'Seeded: intents')

    // ── Seed patterns (idempotent — only insert if table is empty) ─────────────
    const { rows: existingPatterns } = await client.query('SELECT COUNT(*) FROM intent_patterns')
    if (parseInt(existingPatterns[0].count) === 0) {
      const patternSeeds = [
        // intent_name                  pattern                                                                    conf   priority  note
        ['general_chat',       '^(hi|hello|hey|good morning|good evening|thanks|thank you|bye)',              0.99,  100,  'greeting opener'],
        ['cart_action',        '\\b(add to cart|remove from cart|view cart|my cart|clear cart)\\b',           0.98,   90,  'explicit cart command'],
        ['order_status',       '\\b(where is my order|order status|track.*order|delivery status)\\b',         0.98,   90,  'order tracking'],
        ['comparison',         '\\b(compare|vs\\.?|versus|difference between|which is better)\\b',            0.95,   80,  'comparison keywords'],
        ['price_inquiry',      '\\b(how much|price|cost|rate|cheap|expensive|under \\d+|budget)\\b',          0.90,   70,  'price keywords'],
        ['product_recommendation', '\\b(recommend|suggest|best|top|good|which one|what.*buy|help.*find)\\b',  0.80,   60,  'recommendation keywords'],
        ['product_search',     '\\b(show|find|search|look for|looking for|need|want|get me)\\b',              0.75,   50,  'search keywords'],
        ['product_info',       '\\b(detail|spec|feature|info|about|tell me about|what is|describe)\\b',       0.75,   50,  'info keywords'],
      ]
      for (const [intent_name, pattern, confidence, priority, note] of patternSeeds) {
        await client.query(
          `INSERT INTO intent_patterns (intent_name, pattern, confidence, priority, note, source)
           VALUES ($1, $2, $3, $4, $5, 'seeded')`,
          [intent_name, pattern, confidence, priority, note]
        )
      }
      ok('PG', `Seeded: ${patternSeeds.length} intent patterns`)
    } else {
      ok('PG', `Skipped pattern seed — ${existingPatterns[0].count} patterns already exist`)
    }

    // ── Seed system prompt for intent detection ────────────────────────────────
    await client.query(`
      INSERT INTO system_prompts (key, prompt) VALUES (
        'intent_detection',
        'You are an intent classifier for a shopping assistant.
Classify the user''s message into exactly one intent and return ONLY valid JSON.

Intents:
- product_recommendation: user wants suggestions or best picks
- product_search: user is searching for a specific product or category
- price_inquiry: user is asking about the price of something
- comparison: user wants to compare two or more products
- product_info: user wants details, specs, or features of a product
- cart_action: user wants to add, remove, or view cart items
- order_status: user is asking about an order or delivery
- general_chat: greetings, thanks, or unrelated questions

Return this JSON and nothing else:
{
  "intent": "<intent_name>",
  "confidence": <0.0 to 1.0>,
  "sub_intent": "<optional narrower label or null>"
}'
      )
      ON CONFLICT (key) DO NOTHING
    `)
    ok('PG', 'Seeded: system_prompts (intent_detection)')

    await client.query('COMMIT')
    ok('PG', 'All tables committed successfully')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
    await pool.end()
  }
}

// ─── 2. pgvector — create shopping_vectors DB + knowledge table ───────────────

async function setupPgVector() {
  header('pgvector  →  shopping_vectors  (port 5433)')

  const vectorUrl = process.env.SHOPPING_VECTOR_URL || `postgresql://${process.env.USER || 'postgres'}@127.0.0.1:5432/shopping_vectors`
  const parsed    = new URL(vectorUrl)
  const VEC_DB    = decodeURIComponent(parsed.pathname.slice(1))
  const adminU    = new URL(vectorUrl); adminU.pathname = '/postgres'
  const adminUrl  = adminU.toString()

  // Connect to postgres (system DB) to run CREATE DATABASE if needed
  const admin = new Client({ connectionString: adminUrl })
  try {
    await admin.connect()
    log('pgvector', `Connected to ${parsed.pathname.slice(1)}`)

    const exists = await admin.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`, [VEC_DB]
    )
    if (exists.rows.length === 0) {
      await admin.query(`CREATE DATABASE "${VEC_DB}"`)
      ok('pgvector', 'Created database: shopping_vectors')
    } else {
      ok('pgvector', 'Database shopping_vectors already exists — skipping create')
    }
  } finally {
    await admin.end()
  }

  // Connect to shopping_vectors to create the knowledge table
  const pool = new Pool({ connectionString: vectorUrl })
  const client = await pool.connect()

  try {
    await client.query('BEGIN')

    // Enable pgvector extension
    await client.query('CREATE EXTENSION IF NOT EXISTS vector')
    ok('pgvector', 'Extension: vector enabled')

    // Product knowledge table (for RAG)
    await client.query(`
      CREATE TABLE IF NOT EXISTS product_knowledge (
        id          SERIAL PRIMARY KEY,
        content     TEXT    NOT NULL,
        metadata    JSONB   DEFAULT '{}',
        source      TEXT,
        embedding   vector(384),
        created_at  TIMESTAMP DEFAULT NOW()
      )
    `)
    ok('pgvector', 'Table: product_knowledge')

    // IVFFlat index for fast approximate nearest-neighbour search
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_product_knowledge_embedding
      ON product_knowledge USING ivfflat (embedding vector_cosine_ops)
      WITH (lists = 100)
    `)
    ok('pgvector', 'Index: ivfflat cosine on product_knowledge.embedding')

    // Full-text search index (keyword fallback when embeddings not available)
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_product_knowledge_fts
      ON product_knowledge USING gin(to_tsvector('english', content))
    `)
    ok('pgvector', 'Index: GIN full-text on product_knowledge.content')

    await client.query('COMMIT')
    ok('pgvector', 'All tables committed successfully')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
    await pool.end()
  }
}

// ─── 3. MongoDB — create shopping_chat DB + collections + indexes ─────────────

async function setupMongoDB() {
  header('MongoDB Atlas  →  shopping_chat')

  const mongoClient = new MongoClient(process.env.MONGODB || 'mongodb://127.0.0.1:27017', {
    serverSelectionTimeoutMS: 8000,
  })
  await mongoClient.connect()
  log('MongoDB', 'Connected to Atlas cluster')

  const db = mongoClient.db(process.env.SHOPPING_MONGO_DB || 'shopping_chat')

  // ── conversations ──────────────────────────────────────────────────────────
  const conversations = db.collection('conversations')
  await conversations.createIndex({ sessionId: 1, createdAt: -1 })
  await conversations.createIndex({ userId: 1 })
  await conversations.createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 }) // 30-day TTL
  ok('MongoDB', 'Collection: conversations  (indexes: sessionId, userId, TTL-30d)')

  // ── interactions ───────────────────────────────────────────────────────────
  const interactions = db.collection('interactions')
  await interactions.createIndex({ sessionId: 1 })
  await interactions.createIndex({ userId: 1, createdAt: -1 })
  await interactions.createIndex({ intent: 1 })
  ok('MongoDB', 'Collection: interactions  (indexes: sessionId, userId+date, intent)')

  // ── feedback ───────────────────────────────────────────────────────────────
  const feedback = db.collection('feedback')
  await feedback.createIndex({ sessionId: 1 })
  await feedback.createIndex({ userId: 1 })
  await feedback.createIndex({ rating: 1 })
  ok('MongoDB', 'Collection: feedback  (indexes: sessionId, userId, rating)')

  // ── product_clicks ─────────────────────────────────────────────────────────
  const productClicks = db.collection('product_clicks')
  await productClicks.createIndex({ productId: 1 })
  await productClicks.createIndex({ userId: 1, createdAt: -1 })
  await productClicks.createIndex({ action: 1 })
  ok('MongoDB', 'Collection: product_clicks  (indexes: productId, userId+date, action)')

  // Insert a placeholder doc to force DB creation on Atlas (Atlas is lazy — DB only appears after first write)
  const meta = db.collection('_meta')
  await meta.updateOne(
    { _id: 'setup' },
    { $set: { createdAt: new Date(), version: '1.0.0', app: 'shopping-assistant' } },
    { upsert: true }
  )
  ok('MongoDB', 'Database shopping_chat created and initialised')

  await mongoClient.close()
}

// ─── 4. Redis — validate connection + set namespace key ───────────────────────

async function setupRedis() {
  header('Redis  →  DB index 1  (shopping namespace)')

  const redis = createClient({
    url:      process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    database: parseInt(process.env.SHOPPING_REDIS_DB || '1'),
  })

  redis.on('error', () => {})

  await redis.connect()
  log('Redis', 'Connected')

  // Write a canary key to confirm DB 1 is usable
  await redis.set('shopping:_setup', JSON.stringify({ ts: new Date().toISOString() }), { EX: 60 })
  const val = await redis.get('shopping:_setup')
  if (val) {
    ok('Redis', 'DB index 1 ready — canary key written and read back')
  }

  await redis.quit()
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║       Shopping Assistant — Database Setup                ║')
  console.log('╚══════════════════════════════════════════════════════════╝')

  const results = {}

  // Run all setups — report each independently so one failure doesn't block others
  for (const [name, fn] of [
    ['PostgreSQL',  setupPostgres],
    ['pgvector',    setupPgVector],
    ['MongoDB',     setupMongoDB],
    ['Redis',       setupRedis],
  ]) {
    try {
      await fn()
      results[name] = '✓ ok'
    } catch (err) {
      fail(name, err.message)
      results[name] = `✗ ${err.message}`
    }
  }

  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║                      Summary                             ║')
  console.log('╠══════════════════════════════════════════════════════════╣')
  for (const [name, status] of Object.entries(results)) {
    console.log(`║  ${name.padEnd(14)} ${status}`)
  }
  console.log('╚══════════════════════════════════════════════════════════╝\n')

  // Exit with error code if any setup failed
  const anyFailed = Object.values(results).some((s) => s.startsWith('✗'))
  process.exit(anyFailed ? 1 : 0)
}

main()
