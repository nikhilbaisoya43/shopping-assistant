/**
 * products/scraper.js
 *
 * Dynamic product scraper.
 * Flow: schema → Tavily web search → OpenAI extraction → PostgreSQL upsert
 *
 * Usage (API):  POST /products/ingest  { schema: {...} }
 * Usage (CLI):  node products/ingest.js --schema baby_products
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env.local') })

const { pgPool, llm, LLM_MODELS } = require('../config/connections')

const TAVILY_URL = 'https://api.tavily.com/search'

// ─── Cost-guard rules ─────────────────────────────────────────────────────────
// These filters prevent unnecessary Tavily fetches and OpenAI token usage.

// Domains that never contain product listings worth extracting
const BLOCKED_DOMAINS = new Set([
  'youtube.com', 'youtu.be',
  'twitter.com', 'x.com',
  'facebook.com', 'instagram.com', 'pinterest.com', 'tiktok.com',
  'reddit.com', 'quora.com',
  'wikipedia.org', 'wikihow.com',
  'linkedin.com',
  'nytimes.com', 'bbc.com', 'theguardian.com', 'forbes.com',
])

// Minimum characters of usable content before we call OpenAI
const MIN_CONTENT_LEN = 200

// Maximum characters sent to OpenAI per page (controls token cost)
const MAX_CONTENT_LEN = 3500

// Quick relevance check: page must mention a price-like pattern
const PRICE_PATTERN = /₹|\$|rs\.?\s*\d|price|cost|\d+\s*inr|\d{3,}/i

function isDomainBlocked(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    return BLOCKED_DOMAINS.has(host) || [...BLOCKED_DOMAINS].some(d => host.endsWith('.' + d))
  } catch {
    return false
  }
}

function isContentUsable(content, schema) {
  if (!content || content.length < MIN_CONTENT_LEN) return false
  if (!PRICE_PATTERN.test(content)) return false
  // Content must mention the category or at least one search keyword
  const lower = content.toLowerCase()
  const keywords = [schema.category, ...(schema.default_tags || [])]
  return keywords.some(k => lower.includes(k.toLowerCase()))
}

// ─── Tavily search ────────────────────────────────────────────────────────────

async function tavilySearch(query, maxResults = 5) {
  const res = await fetch(TAVILY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key:             process.env.TAVILY_API_KEY,
      query,
      search_depth:        'advanced',
      include_raw_content: true,
      max_results:         maxResults,
    }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Tavily ${res.status}: ${text.slice(0, 200)}`)
  }
  return res.json()
}

// ─── OpenAI extraction ────────────────────────────────────────────────────────

function buildSystemPrompt(schema) {
  const attrLines = Object.entries(schema.attributes_schema || {})
    .map(([k, v]) => `    "${k}": <${v}>`)
    .join(',\n')

  return `You are a product data extractor for a shopping database.

Extract ALL products from the web content that match this category: "${schema.category}".

Return a JSON array. Each element must have:
{
  "name":         "full product name (required)",
  "brand":        "brand/manufacturer name or null",
  "price":        <price in ${schema.currency || 'INR'} as a plain number — strip ₹ $ Rs. commas>,
  "description":  "1-2 sentence description",
  "images":       ["image URL if visible, else omit"],
  "rating":       <rating out of 5 as number, or null>,
  "review_count": <integer count, or null>,
  "tags":         ["keyword1", "keyword2"],
  "attributes": {
${attrLines}
  }
}

Rules:
- price must be a number (e.g. 499 not "₹499")
- Return [] if no matching products found
- Return ONLY the JSON array — no explanation, no markdown`
}

async function extractFromContent(content, schema, sourceUrl) {
  const truncated = content.slice(0, MAX_CONTENT_LEN)

  const response = await llm.chat.completions.create({
    model: LLM_MODELS.standard,
    messages: [
      { role: 'system', content: buildSystemPrompt(schema) },
      { role: 'user',   content: `Source URL: ${sourceUrl}\n\n---\n${truncated}` },
    ],
    temperature: 0.1,
    max_tokens:  2000,
  })

  const raw = response.choices[0]?.message?.content?.trim() || '[]'
  return parseArray(raw, sourceUrl)
}

function parseArray(raw, sourceUrl) {
  try {
    const match = raw.match(/\[[\s\S]*\]/)
    if (!match) return []
    const arr = JSON.parse(match[0])
    if (!Array.isArray(arr)) return []

    return arr
      .filter(p => p.name && p.price != null)
      .map(p => ({
        ...p,
        price:      parseFloat(String(p.price).replace(/[^\d.]/g, '')) || 0,
        images:     Array.isArray(p.images) ? p.images : [],
        tags:       Array.isArray(p.tags)   ? p.tags   : [],
        attributes: typeof p.attributes === 'object' ? p.attributes : {},
        source_url: sourceUrl,
        scraped_at: new Date(),
      }))
      .filter(p => p.price > 0)
  } catch {
    return []
  }
}

// ─── PostgreSQL upsert ────────────────────────────────────────────────────────

async function upsertProduct(product, schema) {
  const {
    name,
    brand        = null,
    price,
    description  = '',
    images       = [],
    rating       = null,
    review_count = null,
    tags         = [],
    attributes   = {},
    source_url,
    scraped_at,
  } = product

  const allTags = [...new Set([...(schema.default_tags || []), ...tags])]

  // Check if already exists
  const existing = await pgPool.query(
    `SELECT id FROM products
     WHERE lower(name) = lower($1)
       AND lower(COALESCE(brand, '')) = lower(COALESCE($2, ''))`,
    [name, brand]
  )

  if (existing.rows.length > 0) {
    await pgPool.query(
      `UPDATE products SET
         price        = $1,
         description  = $2,
         attributes   = $3,
         tags         = $4,
         images       = $5,
         rating       = $6,
         review_count = $7,
         source_url   = $8,
         scraped_at   = $9,
         updated_at   = NOW()
       WHERE id = $10`,
      [
        price, description, JSON.stringify(attributes),
        allTags, images, rating, review_count,
        source_url, scraped_at,
        existing.rows[0].id,
      ]
    )
    return 'updated'
  }

  await pgPool.query(
    `INSERT INTO products
       (name, brand, category, sub_category, price, currency,
        description, attributes, images, tags, in_stock,
        rating, review_count, source_url, scraped_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,$12,$13,$14)`,
    [
      name, brand,
      schema.category,
      schema.sub_category || null,
      price,
      schema.currency || 'INR',
      description,
      JSON.stringify(attributes),
      images,
      allTags,
      rating,
      review_count,
      source_url,
      scraped_at,
    ]
  )
  return 'inserted'
}

// ─── Main orchestrator ────────────────────────────────────────────────────────

/**
 * Scrape products according to a schema definition and store in DB.
 *
 * @param {object} schema        - product schema (see products/schemas/)
 * @param {object} [options]
 * @param {number} [options.maxProducts]     - cap on products per run (default: schema.max_products || 20)
 * @param {number} [options.resultsPerQuery] - Tavily results per search query (default: 5)
 * @param {boolean}[options.dryRun]          - extract but don't write to DB
 * @returns {{ schema, total, inserted, updated, errors, products? }}
 */
async function scrapeBySchema(schema, options = {}) {
  const {
    maxProducts     = schema.max_products || 20,
    resultsPerQuery = 5,
    dryRun          = false,
  } = options

  if (!process.env.TAVILY_API_KEY) {
    throw new Error('TAVILY_API_KEY is not set in .env.local')
  }
  if (!schema.search_queries?.length) {
    throw new Error('schema.search_queries must be a non-empty array')
  }

  const allProducts = []
  const seen = new Set()   // within-run dedup by name+brand

  for (const query of schema.search_queries) {
    if (allProducts.length >= maxProducts) break

    console.log(`  [Tavily] "${query}"`)
    let searchData
    try {
      searchData = await tavilySearch(query, resultsPerQuery)
    } catch (err) {
      console.warn(`  [Tavily] failed: ${err.message}`)
      continue
    }

    for (const result of (searchData.results || [])) {
      if (allProducts.length >= maxProducts) break

      // ── Cost guards: skip before spending any tokens ──────────────────────
      if (isDomainBlocked(result.url)) {
        console.log(`  [skip] blocked domain: ${result.url}`)
        continue
      }
      const content = result.raw_content || result.content || ''
      if (!isContentUsable(content, schema)) {
        console.log(`  [skip] no product signals: ${result.url}`)
        continue
      }
      // ─────────────────────────────────────────────────────────────────────

      let extracted
      try {
        extracted = await extractFromContent(content, schema, result.url)
      } catch (err) {
        console.warn(`  [OpenAI] ${result.url}: ${err.message}`)
        continue
      }

      for (const p of extracted) {
        const key = `${p.name.toLowerCase()}|${(p.brand || '').toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        allProducts.push(p)
        if (allProducts.length >= maxProducts) break
      }
    }

    // Brief pause between queries to avoid rate-limits
    if (schema.search_queries.indexOf(query) < schema.search_queries.length - 1) {
      await new Promise(r => setTimeout(r, 400))
    }
  }

  if (dryRun) {
    return { dryRun: true, schema: schema.category, total: allProducts.length, products: allProducts }
  }

  // Persist
  let inserted = 0, updated = 0, errors = 0
  for (const p of allProducts) {
    try {
      const action = await upsertProduct(p, schema)
      action === 'inserted' ? inserted++ : updated++
      console.log(`  [DB] ${action}: "${p.name}" (${p.brand || 'no brand'}) ₹${p.price}`)
    } catch (err) {
      console.warn(`  [DB] upsert failed for "${p.name}": ${err.message}`)
      errors++
    }
  }

  return {
    schema:   schema.category,
    total:    allProducts.length,
    inserted,
    updated,
    errors,
  }
}

module.exports = { scrapeBySchema }
