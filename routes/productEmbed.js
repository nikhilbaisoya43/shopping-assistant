/**
 * routes/productEmbed.js
 *
 * POST /api/products/embed
 *
 * Reads products from PostgreSQL, generates all-minilm embeddings,
 * and upserts them into pgvector product_knowledge for RAG search.
 *
 * Body (all optional):
 *   { company_name: "Acme", limit: 500 }
 *
 * Response:
 *   { total, embedded, failed, skipped, errors }
 */

const express = require('express')
const { pgPool, vectorPool, llm, LLM_MODELS } = require('../config/connections')

const router    = express.Router()
const BATCH     = 5   // Ollama is local — keep concurrency low

function buildContent(p) {
  const parts = [`${p.name}`]
  if (p.brand) parts.push(`by ${p.brand}`)
  parts.push(`| ${p.category || 'general'}`)
  if (p.sub_category) parts.push(`> ${p.sub_category}`)
  parts.push(`| Price: ${p.currency || 'INR'} ${p.price}`)
  if (p.description) parts.push(`| ${p.description.slice(0, 400)}`)
  if (Array.isArray(p.tags) && p.tags.length) parts.push(`| Tags: ${p.tags.join(', ')}`)
  return parts.join(' ')
}

async function embed(text) {
  const res = await llm.embeddings.create({ model: LLM_MODELS.embedding, input: text })
  return res.data[0].embedding
}

router.post('/', async (req, res) => {
  const { company_name, limit = 500 } = req.body || {}

  let fetchSql = `
    SELECT id, name, brand, category, sub_category, description,
           price, currency, tags, attributes
    FROM products
  `
  const params = []
  if (company_name) {
    fetchSql += ` WHERE attributes->>'source_company' = $1`
    params.push(company_name)
  }
  fetchSql += ` ORDER BY id LIMIT ${parseInt(limit, 10) || 500}`

  let products
  try {
    const { rows } = await pgPool.query(fetchSql, params)
    products = rows
  } catch (err) {
    return res.status(500).json({ error: `DB read failed: ${err.message}` })
  }

  if (!products.length) {
    return res.json({ total: 0, embedded: 0, failed: 0, errors: [] })
  }

  const stats = { total: products.length, embedded: 0, failed: 0, errors: [] }

  for (let i = 0; i < products.length; i += BATCH) {
    const batch = products.slice(i, i + BATCH)

    await Promise.all(batch.map(async (p) => {
      try {
        const content  = buildContent(p)
        const vector   = await embed(content)
        const metadata = {
          product_id:     String(p.id),
          category:       p.category  || null,
          brand:          p.brand     || null,
          source_company: p.attributes?.source_company || company_name || null,
        }

        // Replace any prior embedding for this product
        await vectorPool.query(
          `DELETE FROM product_knowledge WHERE metadata->>'product_id' = $1`,
          [String(p.id)]
        )
        await vectorPool.query(
          `INSERT INTO product_knowledge (content, metadata, embedding, source)
           VALUES ($1, $2, $3::vector, 'product_upload')`,
          [content, JSON.stringify(metadata), `[${vector.join(',')}]`]
        )
        stats.embedded++
      } catch (err) {
        stats.failed++
        stats.errors.push({ product_id: p.id, name: p.name, reason: err.message })
      }
    }))
  }

  res.json(stats)
})

module.exports = router
