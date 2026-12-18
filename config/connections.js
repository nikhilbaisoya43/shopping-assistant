/**
 * connections.js
 * All DB + LLM connections, wired to .env.local variables.
 *
 * Connections:
 *  - PostgreSQL (port 5432)  → products, users, orders, cart  [DB_*]
 *  - pgvector   (port 5433)  → product embeddings             [VECTOR_DB_URL]
 *  - MongoDB    (Atlas)      → conversation history            [MONGODB]
 *  - Redis      (local)      → sessions, pub/sub              [REDIS_URL]
 *  - Ollama     (local)      → LLM + embeddings               [OLLAMA_BASE_URL]
 */

require('dotenv').config({ path: '.env.local' })

const { Pool } = require('pg')
const { MongoClient } = require('mongodb')
const { createClient } = require('redis')
const OpenAI = require('openai')

// ─── PostgreSQL — shopping_db (products, users, orders, cart) ────────────────
const pgPool = new Pool({
  host:     process.env.DB_HOST        || '127.0.0.1',
  port:     process.env.DB_PORT        || 5432,
  database: process.env.SHOPPING_DB    || 'shopping_db',   // dedicated shopping DB
  user:     process.env.DB_USER        || process.env.USER || 'postgres',
  password: process.env.DB_PASSWORD    ?? 'strongpassword',
  ssl:      process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000,
})

pgPool.on('error', (err) => console.error('[PG] Unexpected error:', err.message))

// ─── pgvector — shopping_vectors (semantic product search) ───────────────────
// After setup.js runs, point to the new dedicated DB on port 5433
const vectorPool = new Pool({
  connectionString: process.env.SHOPPING_VECTOR_URL || buildVectorUrl(),
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000,
})

function buildVectorUrl() {
  return `postgresql://${process.env.USER || 'postgres'}@127.0.0.1:5432/shopping_vectors`
}

vectorPool.on('error', (err) => console.error('[pgvector] Unexpected error:', err.message))

// ─── MongoDB Atlas — conversation history, interaction logs ───────────────────
let _mongoClient = null
let _mongoDB = null

async function getMongoDb() {
  if (!_mongoClient) {
    _mongoClient = new MongoClient(process.env.MONGODB || 'mongodb://127.0.0.1:27017', {
      serverSelectionTimeoutMS: 5000,
    })
    await _mongoClient.connect()
  }
  if (!_mongoDB) {
    // Dedicated shopping database — created by scripts/setup.js
    _mongoDB = _mongoClient.db(process.env.SHOPPING_MONGO_DB || 'shopping_chat')
  }
  return _mongoDB
}

// ─── Redis — DB index 1 (shopping namespace, index 0 = default) ────────
const redisClient = createClient({
  url:      process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  database: parseInt(process.env.SHOPPING_REDIS_DB || '1'),
})

// Log only once per error type to avoid flooding the console on reconnect storms
let _lastRedisErr = ''
redisClient.on('error', (err) => {
  if (err.message !== _lastRedisErr) {
    console.warn('[Redis] Error:', err.message)
    _lastRedisErr = err.message
  }
})

async function connectRedis() {
  if (!redisClient.isOpen) {
    await redisClient.connect()
  }
  return redisClient
}

// ─── Ollama (OpenAI-compatible local LLM) ────────────────────────────────────
// Ollama exposes an OpenAI-compatible API at localhost:11434/v1
const llm = new OpenAI({
  apiKey:  'ollama',   // Ollama ignores the key but the client requires a value
  baseURL: process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
})

const LLM_MODELS = {
  fast:      process.env.LLM_FAST_MODEL     || 'qwen2.5:1.5b',  // intent/context
  standard:  process.env.LLM_STANDARD_MODEL || 'qwen2.5:1.5b',  // final response
  embedding: process.env.EMBEDDING_MODEL    || 'all-minilm',     // RAG embeddings (384-dim)
}

// ─── Health check ─────────────────────────────────────────────────────────────
async function checkConnections() {
  const results = {}

  try {
    await pgPool.query('SELECT 1')
    results.postgres = 'ok'
  } catch (e) {
    results.postgres = `error: ${e.message}`
  }

  try {
    await vectorPool.query('SELECT 1')
    results.vectorDb = 'ok'
  } catch (e) {
    results.vectorDb = `error: ${e.message}`
  }

  try {
    await getMongoDb()
    results.mongodb = 'ok'
  } catch (e) {
    results.mongodb = `error: ${e.message}`
  }

  try {
    await connectRedis()
    results.redis = 'ok'
  } catch (e) {
    results.redis = `error: ${e.message}`
  }

  return results
}

module.exports = {
  pgPool,
  vectorPool,
  getMongoDb,
  redisClient,
  connectRedis,
  llm,
  LLM_MODELS,
  checkConnections,
}
