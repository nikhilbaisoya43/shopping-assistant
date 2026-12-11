/**
 * Layer 4 — Knowledge Retrieval (RAG)
 * Converts the user query to an embedding, then searches pgvector
 * for semantically relevant product knowledge chunks.
 *
 * Expected pgvector table (run once to set up):
 *
 *   CREATE EXTENSION IF NOT EXISTS vector;
 *   CREATE TABLE IF NOT EXISTS product_knowledge (
 *     id          SERIAL PRIMARY KEY,
 *     content     TEXT NOT NULL,
 *     metadata    JSONB DEFAULT '{}',
 *     embedding   vector(1536),
 *     created_at  TIMESTAMP DEFAULT NOW()
 *   );
 *   CREATE INDEX ON product_knowledge USING ivfflat (embedding vector_cosine_ops);
 */

const { vectorPool, llm, LLM_MODELS } = require('../config/connections')

const TOP_K = 5           // number of knowledge chunks to retrieve
const MIN_SCORE = 0.65    // cosine similarity threshold (0–1)

/**
 * Retrieve relevant knowledge chunks for a query
 * @param {string} query - user message or enriched search string
 * @param {object} context - extracted context for metadata filtering
 * @returns {Array<{ content: string, score: number, metadata: object }>}
 */
async function retrieveKnowledge(query, context = {}) {
  try {
    const embedding = await getEmbedding(query)
    if (!embedding) return []

    return await vectorSearch(embedding, context)
  } catch (err) {
    console.error('[KnowledgeRetrieval] Error:', err.message)
    return []
  }
}

async function getEmbedding(text) {
  try {
    const response = await llm.embeddings.create({
      model: LLM_MODELS.embedding,
      input: text,
    })
    return response.data[0]?.embedding || null
  } catch (err) {
    console.warn('[KnowledgeRetrieval] Embedding unavailable, using keyword fallback:', err.message)
    return null
  }
}

/**
 * Search pgvector for relevant chunks using cosine similarity
 */
async function vectorSearch(embedding, context) {
  const embeddingStr = `[${embedding.join(',')}]`

  // Optional metadata filter for category
  const categoryFilter = context.category
    ? `AND metadata->>'category' ILIKE '%${sanitize(context.category)}%'`
    : ''

  const sql = `
    SELECT
      content,
      metadata,
      1 - (embedding <=> $1::vector) AS score
    FROM product_knowledge
    WHERE 1 - (embedding <=> $1::vector) >= $2
    ${categoryFilter}
    ORDER BY embedding <=> $1::vector
    LIMIT $3
  `

  const result = await vectorPool.query(sql, [embeddingStr, MIN_SCORE, TOP_K])
  return result.rows.map((row) => ({
    content:  row.content,
    score:    parseFloat(row.score).toFixed(3),
    metadata: row.metadata || {},
  }))
}

/**
 * Keyword fallback when embeddings are not available
 * Uses PostgreSQL full-text search on the knowledge table
 */
async function keywordSearch(query, context) {
  try {
    const categoryFilter = context.category
      ? `AND metadata->>'category' ILIKE '%${sanitize(context.category)}%'`
      : ''

    const sql = `
      SELECT
        content,
        metadata,
        ts_rank(to_tsvector('english', content), plainto_tsquery('english', $1)) AS score
      FROM product_knowledge
      WHERE to_tsvector('english', content) @@ plainto_tsquery('english', $1)
      ${categoryFilter}
      ORDER BY score DESC
      LIMIT $2
    `

    const result = await vectorPool.query(sql, [query, TOP_K])
    return result.rows.map((row) => ({
      content:  row.content,
      score:    parseFloat(row.score).toFixed(3),
      metadata: row.metadata || {},
    }))
  } catch (err) {
    console.warn('[KnowledgeRetrieval] Keyword search also failed:', err.message)
    return []
  }
}

/**
 * Store a new knowledge chunk with its embedding
 * Call this when adding product documentation / guides to the knowledge base
 */
async function indexKnowledge(content, metadata = {}) {
  const embedding = await getEmbedding(content)
  if (!embedding) {
    throw new Error('Could not generate embedding — check OPENAI_API_KEY in .env.local')
  }

  const embeddingStr = `[${embedding.join(',')}]`
  await vectorPool.query(
    `INSERT INTO product_knowledge (content, metadata, embedding)
     VALUES ($1, $2, $3::vector)`,
    [content, JSON.stringify(metadata), embeddingStr]
  )
}

/** Prevent SQL injection in dynamic string interpolation */
function sanitize(str) {
  return String(str).replace(/['";\-]/g, '')
}

module.exports = { retrieveKnowledge, indexKnowledge, keywordSearch }
