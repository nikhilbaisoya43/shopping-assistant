/**
 * core/intentLoader.js
 *
 * Two-tier loading strategy:
 *
 *  1. FULL LOAD  — runs once at server startup (preloadIntentConfig) and every
 *                  CACHE_TTL minutes after that (getIntentConfig TTL check).
 *                  Fetches all active intents + patterns from DB.
 *
 *  2. INCREMENTAL — called by intentDiscoverer / intentLearner after they insert
 *                   a new row. Fetches ONLY rows with created_at >= last load time
 *                   and merges them into the live cache. No full DB scan.
 *
 * Net result: zero DB hits per request (cache always warm after startup),
 * minimal DB hits when the system auto-learns (1–2 row fetch instead of full reload).
 */

const { pgPool } = require('../config/connections')

const CACHE_TTL = 5 * 60 * 1000   // full refresh every 5 min (catches manual DB edits)

let _cache      = null
let _loadedAt   = 0   // ms timestamp — used for TTL check

// ─── Hardcoded fallback (DB completely unavailable) ───────────────────────────
const FALLBACK_INTENTS = [
  { name: 'product_recommendation', description: 'user wants suggestions or best picks',            pipeline_handler: 'product' },
  { name: 'product_search',         description: 'user is searching for a specific product',        pipeline_handler: 'product' },
  { name: 'price_inquiry',          description: 'user is asking about the price of something',     pipeline_handler: 'product' },
  { name: 'comparison',             description: 'user wants to compare two or more products',      pipeline_handler: 'product' },
  { name: 'product_info',           description: 'user wants details, specs, or features',          pipeline_handler: 'product' },
  { name: 'cart_action',            description: 'user wants to add, remove, or view cart items',   pipeline_handler: 'cart'    },
  { name: 'order_status',           description: 'user is asking about an order or delivery',       pipeline_handler: 'order'   },
  { name: 'general_chat',           description: 'greetings, thanks, or unrelated questions',       pipeline_handler: 'chat'    },
]

const FALLBACK_PATTERNS = [
  { id: null, intent_name: 'general_chat',           pattern: '^(hi|hello|hey|good morning|good evening|thanks|thank you|bye)',         confidence: 0.99, priority: 100 },
  { id: null, intent_name: 'cart_action',            pattern: '\\b(add to cart|remove from cart|view cart|my cart|clear cart)\\b',      confidence: 0.98, priority:  90 },
  { id: null, intent_name: 'order_status',           pattern: '\\b(where is my order|order status|track.*order|delivery status)\\b',    confidence: 0.98, priority:  90 },
  { id: null, intent_name: 'comparison',             pattern: '\\b(compare|vs\\.?|versus|difference between|which is better)\\b',       confidence: 0.95, priority:  80 },
  { id: null, intent_name: 'price_inquiry',          pattern: '\\b(how much|price|cost|rate|cheap|expensive|under \\d+|budget)\\b',     confidence: 0.90, priority:  70 },
  { id: null, intent_name: 'product_recommendation', pattern: '\\b(recommend|suggest|best|top|good|which one|what.*buy|help.*find)\\b', confidence: 0.80, priority:  60 },
  { id: null, intent_name: 'product_search',         pattern: '\\b(show|find|search|look for|looking for|need|want|get me)\\b',         confidence: 0.75, priority:  50 },
  { id: null, intent_name: 'product_info',           pattern: '\\b(detail|spec|feature|info|about|tell me about|what is|describe)\\b',  confidence: 0.75, priority:  50 },
]

// ─── Dynamic prompt builder ───────────────────────────────────────────────────

function buildSystemPrompt(intents) {
  const intentList = intents
    .map(i => `- ${i.name}: ${i.description}`)
    .join('\n')

  return `You are an intent classifier for a shopping assistant.
Classify the user's message into exactly one intent and return ONLY valid JSON.

Known intents:
${intentList}
- unknown: message does not fit any intent above

Return this JSON and nothing else:
{
  "intent": "<intent_name>",
  "confidence": <0.0 to 1.0>,
  "sub_intent": "<optional narrower label or null>"
}`
}

// ─── Full DB load ─────────────────────────────────────────────────────────────

async function loadFromDB() {
  const [intentsRes, patternsRes] = await Promise.all([
    pgPool.query(`
      SELECT name, description, COALESCE(pipeline_handler, 'product') AS pipeline_handler
      FROM intents
      WHERE active = true
      ORDER BY name
    `),
    pgPool.query(`
      SELECT ip.id, ip.intent_name, ip.pattern, ip.confidence, ip.priority
      FROM intent_patterns ip
      JOIN intents i ON i.name = ip.intent_name
      WHERE ip.active = true AND i.active = true
      ORDER BY ip.priority DESC, ip.confidence DESC
    `),
  ])

  const intents      = intentsRes.rows
  const validIntents = new Set(intents.map(r => r.name))
  validIntents.add('unknown')

  const handlerMap = {}
  for (const i of intents) handlerMap[i.name] = i.pipeline_handler

  return {
    patterns:     patternsRes.rows,
    systemPrompt: buildSystemPrompt(intents),
    validIntents,
    intents,
    handlerMap,
  }
}

// ─── Incremental merge ────────────────────────────────────────────────────────
// Fetches only rows inserted since _loadedAt and merges them into the live cache.
// Called after auto-discover / auto-learn inserts 1-2 new rows.

async function incrementalMerge() {
  // 2-second buffer to avoid missing rows due to clock skew between app + DB
  const since = new Date(_loadedAt - 2000)

  const [newIntentsRes, newPatternsRes] = await Promise.all([
    pgPool.query(`
      SELECT name, description, COALESCE(pipeline_handler, 'product') AS pipeline_handler
      FROM intents
      WHERE active = true AND created_at >= $1
    `, [since]),
    pgPool.query(`
      SELECT ip.id, ip.intent_name, ip.pattern, ip.confidence, ip.priority
      FROM intent_patterns ip
      JOIN intents i ON i.name = ip.intent_name
      WHERE ip.active = true AND i.active = true AND ip.created_at >= $1
    `, [since]),
  ])

  let newIntentCount   = 0
  let newPatternCount  = 0

  // Merge new intents (skip ones already in cache)
  for (const row of newIntentsRes.rows) {
    if (!_cache.validIntents.has(row.name)) {
      _cache.intents.push(row)
      _cache.validIntents.add(row.name)
      _cache.handlerMap[row.name] = row.pipeline_handler
      newIntentCount++
    }
  }

  // Merge new patterns (skip ones already in cache by id)
  const existingIds = new Set(_cache.patterns.filter(p => p.id != null).map(p => p.id))
  for (const row of newPatternsRes.rows) {
    if (!existingIds.has(row.id)) {
      _cache.patterns.push(row)
      newPatternCount++
    }
  }

  if (newIntentCount > 0 || newPatternCount > 0) {
    // Re-sort patterns by priority then confidence
    _cache.patterns.sort((a, b) =>
      (b.priority - a.priority) || (parseFloat(b.confidence) - parseFloat(a.confidence))
    )
    // Rebuild system prompt only when intents changed (patterns don't affect it)
    if (newIntentCount > 0) {
      _cache.systemPrompt = buildSystemPrompt(_cache.intents)
    }
    console.log(`[IntentLoader] Incremental: +${newIntentCount} intents, +${newPatternCount} patterns — cache now has ${_cache.intents.length} intents, ${_cache.patterns.length} patterns`)
  }

  _loadedAt = Date.now()
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Returns the live config. Serves from cache if within TTL.
 * Does a full reload when TTL expires (catches manual DB edits, deactivations).
 */
async function getIntentConfig() {
  const now = Date.now()
  if (_cache && now - _loadedAt < CACHE_TTL) return _cache

  try {
    _cache    = await loadFromDB()
    _loadedAt = now
    console.log(`[IntentLoader] Full load: ${_cache.patterns.length} patterns, ${_cache.intents.length} intents`)
  } catch (err) {
    if (_cache) {
      console.warn('[IntentLoader] DB unavailable — using cached config')
    } else {
      console.warn('[IntentLoader] DB unavailable — using hardcoded fallback')
      const fallbackHandlerMap = {}
      for (const i of FALLBACK_INTENTS) fallbackHandlerMap[i.name] = i.pipeline_handler
      _cache = {
        patterns:     FALLBACK_PATTERNS,
        systemPrompt: buildSystemPrompt(FALLBACK_INTENTS),
        validIntents: new Set([...FALLBACK_INTENTS.map(i => i.name), 'unknown']),
        intents:      FALLBACK_INTENTS,
        handlerMap:   fallbackHandlerMap,
      }
      _loadedAt = now
    }
  }

  return _cache
}

/**
 * Called after auto-discover / auto-learn inserts a new row.
 * If cache is warm: incremental merge (cheap — 2 small queries).
 * If cache is cold: full load.
 */
async function reloadIntentConfig() {
  if (_cache) {
    return incrementalMerge()
  }
  return getIntentConfig()
}

/**
 * Called once at server startup to warm the cache before the first request.
 */
async function preloadIntentConfig() {
  await getIntentConfig()
}

function recordHit(patternId) {
  if (!patternId) return
  pgPool.query(
    'UPDATE intent_patterns SET hit_count = hit_count + 1 WHERE id = $1',
    [patternId]
  ).catch(() => {})
}

module.exports = { getIntentConfig, reloadIntentConfig, preloadIntentConfig, recordHit }
