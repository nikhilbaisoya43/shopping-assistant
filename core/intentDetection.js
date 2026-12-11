/**
 * Layer 1 — Intent Detection
 *
 * Priority:
 *  1. DB regex patterns (fast, no LLM, ordered by priority)
 *  2. LLM classification using a prompt built dynamically from the intents table
 *
 * Self-improvement hooks (fire-and-forget, never block the response):
 *  - learnFromMessage   → extracts a new regex when LLM classified something
 *  - discoverNewIntent  → creates a brand-new intent when LLM returns "unknown"
 *                         or confidence < 0.50
 *
 * Both intents and patterns are fully DB-driven and hot-reloaded every 5 min.
 */

const { llm, LLM_MODELS }          = require('../config/connections')
const { getIntentConfig, recordHit } = require('./intentLoader')
const { learnFromMessage }           = require('./intentLearner')
const { discoverNewIntent }          = require('./intentDiscoverer')

// Compiled regex cache — avoids re-compiling same pattern every request
const _regexCache = new Map()

function getRegex(pattern) {
  if (!_regexCache.has(pattern)) {
    try   { _regexCache.set(pattern, new RegExp(pattern, 'i')) }
    catch { return null }
  }
  return _regexCache.get(pattern)
}

/**
 * Detect intent from user message
 * @param {string} message
 * @param {object} session
 * @returns {{ intent, confidence, sub_intent, source, pattern_id? }}
 */
async function detectIntent(message, session = {}) {
  const lower = message.toLowerCase().trim()
  const { patterns, systemPrompt, validIntents, intents, handlerMap } = await getIntentConfig()

  // ── 1. DB regex patterns ──────────────────────────────────────────────────────
  for (const row of patterns) {
    const re = getRegex(row.pattern)
    if (!re) continue
    if (re.test(lower)) {
      recordHit(row.id)
      return {
        intent:           row.intent_name,
        confidence:       parseFloat(row.confidence),
        sub_intent:       null,
        source:           'db_pattern',
        pattern_id:       row.id,
        pipeline_handler: handlerMap[row.intent_name] || 'product',
      }
    }
  }

  // ── 2. LLM classification ─────────────────────────────────────────────────────
  try {
    const contextHint = session.state ? `User is currently in state: ${session.state}. ` : ''

    const response = await llm.chat.completions.create({
      model: LLM_MODELS.fast,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: `${contextHint}User message: "${message}"` },
      ],
      temperature: 0.1,
      max_tokens:  120,
    })

    const raw    = response.choices[0]?.message?.content?.trim()
    const result = parseIntentResponse(raw, validIntents)

    // ── Self-improvement hooks (fire-and-forget) ──────────────────────────────
    if (result.intent === 'unknown') {
      discoverNewIntent(message, intents)
    } else if (result.sub_intent && result.sub_intent.length > 3) {
      discoverNewIntent(message, intents, result.sub_intent)
    } else if (result.confidence >= 0.78) {
      learnFromMessage(message, result.intent, result.confidence)
    }

    const finalIntent = result.intent === 'unknown' ? 'general_chat' : result.intent
    return {
      ...result,
      intent:           finalIntent,
      source:           'llm',
      pipeline_handler: handlerMap[finalIntent] || 'product',
    }
  } catch (err) {
    if (err.cause?.code === 'ECONNREFUSED' || err.message?.includes('Connection error')) {
      console.warn('[IntentDetection] Ollama offline — using regex fallback')
    } else {
      console.error('[IntentDetection] LLM error:', err.message)
    }
    return { intent: 'product_search', confidence: 0.6, sub_intent: null, source: 'fallback', pipeline_handler: 'product' }
  }
}

function parseIntentResponse(raw, validIntents) {
  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/)
    if (!jsonMatch) throw new Error('No JSON')

    const parsed     = JSON.parse(jsonMatch[0])
    const isValid    = validIntents.has(parsed.intent)
    const intent     = isValid ? parsed.intent : 'unknown'

    return {
      intent,
      confidence: typeof parsed.confidence === 'number'
        ? Math.min(1, Math.max(0, parsed.confidence))
        : 0.7,
      sub_intent: parsed.sub_intent || null,
    }
  } catch {
    return { intent: 'product_search', confidence: 0.5, sub_intent: null }
  }
}

module.exports = { detectIntent }
