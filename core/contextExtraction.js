/**
 * Layer 2 — Context Extraction
 * Pulls structured entities from the user's message.
 * Merges with existing session context so nothing is lost between turns.
 */

const { llm, LLM_MODELS } = require('../config/connections')

const SYSTEM_PROMPT = `You are an entity extractor for a shopping assistant.
Extract shopping-related entities from the user's message and return ONLY valid JSON.

Fields to extract (use null if not mentioned):
{
  "category": "<product category or null>",
  "brand": "<brand name or null>",
  "budget": "<low|medium|high or a number or null>",
  "price_min": <number or null>,
  "price_max": <number or null>,
  "attributes": ["<list of features/requirements>"],
  "quantity": <number or null>,
  "age_group": "<baby|kids|teens|adults|seniors or null>",
  "issue": "<problem the user is trying to solve or null>",
  "product_name": "<specific product name if mentioned or null>",
  "color": "<color preference or null>",
  "size": "<size preference or null>"
}

Only return the JSON object. No explanation.`

/**
 * Extract structured context from user message
 * @param {string} message - raw user input
 * @param {object} existingContext - context already in session (merged in)
 * @returns {object} merged context object
 */
async function extractContext(message, existingContext = {}) {
  // Quick regex pre-extraction for common patterns
  const preExtracted = regexPreExtract(message)

  try {
    const response = await llm.chat.completions.create({
      model: LLM_MODELS.fast,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `Message: "${message}"` },
      ],
      temperature: 0.1,
      max_tokens: 300,
    })

    const raw = response.choices[0]?.message?.content?.trim()
    const llmContext = parseContextResponse(raw)
    const merged = mergeContexts(existingContext, preExtracted, llmContext)
    return sanitizeContext(merged)
  } catch (err) {
    if (err.cause?.code === 'ECONNREFUSED' || err.message?.includes('Connection error')) {
      console.warn('[ContextExtraction] Ollama offline — using regex fallback')
    } else {
      console.error('[ContextExtraction] LLM error:', err.message)
    }
    return sanitizeContext(mergeContexts(existingContext, preExtracted, {}))
  }
}

/**
 * Fast regex extraction for common patterns without LLM cost
 */
function regexPreExtract(message) {
  const ctx = {}
  const lower = message.toLowerCase()

  // Budget keywords
  if (/\b(under|below|less than|max|maximum)\s*₹?\$?\s*(\d+)/i.test(message)) {
    const match = message.match(/\b(under|below|less than|max|maximum)\s*₹?\$?\s*(\d+)/i)
    ctx.price_max = parseInt(match[2])
  }
  if (/\b(above|over|more than|min|minimum|at least)\s*₹?\$?\s*(\d+)/i.test(message)) {
    const match = message.match(/\b(above|over|more than|min|minimum|at least)\s*₹?\$?\s*(\d+)/i)
    ctx.price_min = parseInt(match[2])
  }

  // Budget tier
  if (/\b(cheap|affordable|budget|low[- ]cost)\b/.test(lower)) ctx.budget = 'low'
  else if (/\b(premium|high[- ]end|luxury|expensive|best)\b/.test(lower)) ctx.budget = 'high'
  else if (/\b(mid[- ]range|moderate|medium)\b/.test(lower)) ctx.budget = 'medium'

  // Age group
  if (/\b(\d+)[- ]month[- ]old\b/.test(lower)) ctx.age_group = 'baby'
  else if (/\b(baby|infant|newborn|toddler)\b/.test(lower)) ctx.age_group = 'baby'
  else if (/\b(kid|child|children)\b/.test(lower)) ctx.age_group = 'kids'

  // Quantity
  const qtyMatch = message.match(/\b(\d+)\s*(piece|pcs|unit|set|pack)\b/i)
  if (qtyMatch) ctx.quantity = parseInt(qtyMatch[1])

  return ctx
}

/**
 * Merge multiple context layers — later args override earlier for non-null values
 */
function mergeContexts(...contexts) {
  const result = {}
  for (const ctx of contexts) {
    if (!ctx) continue
    for (const [key, val] of Object.entries(ctx)) {
      if (val !== null && val !== undefined) {
        if (key === 'attributes' && Array.isArray(val) && val.length > 0) {
          result[key] = [...new Set([...(result[key] || []), ...val])]
        } else if (val !== null) {
          result[key] = val
        }
      }
    }
  }
  return result
}

/**
 * Parse LLM JSON response safely
 */
function parseContextResponse(raw) {
  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return {}
    const parsed = JSON.parse(jsonMatch[0])

    // Clean out null values
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => v !== null && v !== undefined)
    )
  } catch {
    return {}
  }
}

/**
 * Fix common small-model mistakes before context reaches the pipeline
 */
function sanitizeContext(ctx) {
  // If LLM set price_min === price_max it confused a one-sided constraint — drop min
  if (ctx.price_min && ctx.price_max && ctx.price_min === ctx.price_max) {
    delete ctx.price_min
  }
  // "issue" field sometimes gets the whole query — trim it to ≤ 60 chars
  if (ctx.issue && ctx.issue.length > 60) {
    ctx.issue = ctx.issue.slice(0, 60)
  }
  return ctx
}

module.exports = { extractContext }
