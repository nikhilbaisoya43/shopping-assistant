/**
 * Layer 5 — Product Matching Engine
 * Queries PostgreSQL for products matching the extracted context,
 * then scores and ranks them by relevance.
 *
 * Expected products table (run once to set up):
 *
 *   CREATE TABLE IF NOT EXISTS products (
 *     id           SERIAL PRIMARY KEY,
 *     name         TEXT NOT NULL,
 *     description  TEXT,
 *     category     TEXT,
 *     brand        TEXT,
 *     price        NUMERIC(10,2),
 *     currency     TEXT DEFAULT 'INR',
 *     attributes   JSONB DEFAULT '{}',
 *     images       TEXT[],
 *     in_stock     BOOLEAN DEFAULT true,
 *     rating       NUMERIC(3,2),
 *     review_count INTEGER DEFAULT 0,
 *     tags         TEXT[],
 *     created_at   TIMESTAMP DEFAULT NOW()
 *   );
 */

const { pgPool } = require('../config/connections')

const MAX_PRODUCTS = 6   // max results to return to the LLM

/**
 * Find and rank products based on extracted context
 * @param {object} context - from contextExtraction layer
 * @param {object} intent  - from intentDetection layer
 * @returns {Array<object>} ranked product list
 */
async function matchProducts(context, intent) {
  try {
    let products = await queryProducts(context)

    // Strict query returned nothing — fall back to keyword search across
    // name, description, tags using the product_name or raw issue text
    if (products.length === 0) {
      const keyword = context.product_name || context.issue || null
      if (keyword) {
        products = await keywordFallback(keyword, context.price_max, context.price_min)
      }
    }

    if (products.length === 0) return []
    return rankProducts(products, context, intent)
  } catch (err) {
    console.error('[ProductMatcher] Error:', err.message)
    return []
  }
}

/**
 * Build and execute a parameterized query based on context
 */
async function queryProducts(context) {
  const conditions = ['in_stock = true']
  const params = []
  let i = 1

  if (context.category) {
    conditions.push(`category ILIKE $${i}`)
    params.push(`%${context.category}%`)
    i++
  }

  if (context.brand) {
    conditions.push(`brand ILIKE $${i}`)
    params.push(`%${context.brand}%`)
    i++
  }

  if (context.price_max) {
    conditions.push(`price <= $${i}`)
    params.push(context.price_max)
    i++
  }

  if (context.price_min) {
    conditions.push(`price >= $${i}`)
    params.push(context.price_min)
    i++
  }

  // Budget tier → price range heuristic (adjust to your catalog's price ranges)
  if (context.budget && !context.price_max && !context.price_min) {
    if (context.budget === 'low') {
      conditions.push(`price <= $${i}`)
      params.push(1000)
      i++
    } else if (context.budget === 'high') {
      conditions.push(`price >= $${i}`)
      params.push(5000)
      i++
    }
  }

  // Tag / attribute search using free-text keywords
  if (context.issue) {
    conditions.push(`(description ILIKE $${i} OR tags::text ILIKE $${i})`)
    params.push(`%${context.issue}%`)
    i++
  }

  if (context.product_name) {
    conditions.push(`name ILIKE $${i}`)
    params.push(`%${context.product_name}%`)
    i++
  }

  const where = conditions.length > 0
    ? `WHERE ${conditions.join(' AND ')}`
    : ''

  const sql = `
    SELECT
      id, name, description, category, brand,
      price, currency, images, rating, review_count,
      attributes, tags, in_stock
    FROM products
    ${where}
    ORDER BY rating DESC NULLS LAST, review_count DESC
    LIMIT $${i}
  `
  params.push(MAX_PRODUCTS * 3)  // fetch 3× then re-rank

  const result = await pgPool.query(sql, params)
  return result.rows
}

/**
 * Keyword fallback — splits product_name into tokens, searches across
 * name, description, and tags with OR so partial matches still surface
 */
async function keywordFallback(keyword, priceMax, priceMin) {
  try {
    // Split into individual words, drop short stop-words
    const tokens = keyword.toLowerCase().split(/\s+/).filter(t => t.length > 2)
    if (!tokens.length) return []

    const orClauses = tokens.map((_, idx) =>
      `(name ILIKE $${idx + 1} OR description ILIKE $${idx + 1} OR tags::text ILIKE $${idx + 1})`
    ).join(' OR ')

    const params = tokens.map(t => `%${t}%`)
    let sql = `
      SELECT id, name, description, category, brand,
             price, currency, images, rating, review_count,
             attributes, tags, in_stock
      FROM products
      WHERE in_stock = true AND (${orClauses})
    `

    if (priceMax) {
      params.push(priceMax)
      sql += ` AND price <= $${params.length}`
    }
    if (priceMin) {
      params.push(priceMin)
      sql += ` AND price >= $${params.length}`
    }

    params.push(MAX_PRODUCTS * 3)
    sql += ` ORDER BY rating DESC NULLS LAST LIMIT $${params.length}`

    const result = await pgPool.query(sql, params)
    if (result.rows.length) {
      console.log(`[ProductMatcher] Keyword fallback found ${result.rows.length} results for "${keyword}"`)
    }
    return result.rows
  } catch (err) {
    console.error('[ProductMatcher] Keyword fallback error:', err.message)
    return []
  }
}

/**
 * Score and rank products after DB fetch
 * Scoring signals: rating, review count, price fit, attribute match
 */
function rankProducts(products, context, intent) {
  const scored = products.map((p) => {
    let score = 0

    // Rating weight (0–5 → 0–40 pts)
    if (p.rating) score += parseFloat(p.rating) * 8

    // Popularity weight (review count, capped at 20 pts)
    score += Math.min(p.review_count || 0, 500) / 25

    // Budget fit (price within preferred range → 20 pts bonus)
    if (context.price_max && p.price <= context.price_max) score += 20
    if (context.price_min && p.price >= context.price_min) score += 10

    // Attribute match (check JSON attributes field)
    if (context.attributes?.length && p.attributes) {
      const attrStr = JSON.stringify(p.attributes).toLowerCase()
      for (const attr of context.attributes) {
        if (attrStr.includes(attr.toLowerCase())) score += 10
      }
    }

    // Issue / tag match
    if (context.issue && p.tags) {
      const tagStr = (p.tags || []).join(' ').toLowerCase()
      if (tagStr.includes(context.issue.toLowerCase())) score += 15
    }

    return { ...p, _score: score }
  })

  return scored
    .sort((a, b) => b._score - a._score)
    .slice(0, MAX_PRODUCTS)
    .map(({ _score, ...p }) => formatProduct(p))  // remove internal score
}

/**
 * Normalize product shape for downstream layers
 */
function formatProduct(p) {
  return {
    id:          p.id,
    name:        p.name,
    brand:       p.brand        || null,
    category:    p.category     || null,
    price:       parseFloat(p.price),
    currency:    p.currency     || 'INR',
    description: p.description  || '',
    image:       p.images?.[0]  || null,
    rating:      p.rating       ? parseFloat(p.rating) : null,
    reviews:     p.review_count || 0,
    in_stock:    p.in_stock,
    attributes:  p.attributes   || {},
  }
}

/**
 * Get a single product by ID — used in response validation
 */
async function getProductById(id) {
  try {
    const result = await pgPool.query(
      'SELECT * FROM products WHERE id = $1',
      [id]
    )
    return result.rows[0] ? formatProduct(result.rows[0]) : null
  } catch {
    return null
  }
}

module.exports = { matchProducts, getProductById }
