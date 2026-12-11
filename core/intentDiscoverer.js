/**
 * core/intentDiscoverer.js  —  Auto-discovers and creates new intents
 *
 * Triggered (fire-and-forget) when:
 *   - LLM returns intent = "unknown"
 *   - LLM returns a sub_intent (message is more specific than any existing bucket)
 *
 * Single AI call decides:
 *   A) MERGE — this is a variant of an existing intent; add a new pattern to it
 *   B) CREATE — genuinely new intent; name it, assign a pipeline_handler, and add first pattern
 *
 * pipeline_handler controls which code path handles the intent:
 *   chat    — greeting / off-topic  (no product lookup)
 *   product — product search / recommendation / info / comparison / price
 *   cart    — cart operations
 *   order   — order status / tracking
 *   support — returns / complaints / warranty / refunds
 */

const { pgPool, llm, LLM_MODELS } = require('../config/connections')
const { reloadIntentConfig }       = require('./intentLoader')

// ─── Prompt ───────────────────────────────────────────────────────────────────

function buildPrompt(existingIntentList, subIntentHint) {
  return `You are improving the intent detection system of a shopping assistant.

Existing intents (name | pipeline_handler | description):
${existingIntentList}

A user message needs classification. The classifier was uncertain${subIntentHint ? ` and flagged sub_intent="${subIntentHint}"` : ' (low confidence or unknown)'}.

pipeline_handler values:
  chat    — greeting, small talk, off-topic
  product — product search, recommendation, info, comparison, price
  cart    — cart add/remove/view
  order   — order status, tracking, delivery
  support — returns, refunds, complaints, warranty, exchange

Decide ONE of:
  A) MERGE: the message is a VARIANT of an existing intent (same user need, different wording)
  B) CREATE: the message is a GENUINELY NEW, recurring shopping need not covered by any existing intent

Rules for CREATE:
  - Must be clearly different from ALL existing intents
  - Must be a real, recurring shopping-domain need
  - One-off oddities → MERGE into the closest existing intent instead

Return ONLY valid JSON — no explanation:

If MERGE:
{ "action": "merge", "target": "<existing_intent_name>", "pattern": "\\\\b(key|phrase|here)\\\\b" }

If CREATE:
{
  "action":           "create",
  "name":             "snake_case_max_25_chars",
  "description":      "One sentence: what the user wants",
  "pipeline_handler": "chat|product|cart|order|support",
  "pattern":          "\\\\b(key|phrase|here)\\\\b"
}`
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function parseResponse(raw) {
  try {
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return null
    const parsed = JSON.parse(match[0])
    if (!parsed.action) return null
    return parsed
  } catch {
    return null
  }
}

function isValidIntentName(name) {
  return /^[a-z][a-z0-9_]{2,29}$/.test(name)
}

const VALID_HANDLERS = new Set(['chat', 'product', 'cart', 'order', 'support'])

function sanitisePattern(raw, fallbackMessage) {
  let pattern = (raw || '').replace(/^\/|\/[gimsuy]*$/g, '').trim()
  let re
  try {
    re = new RegExp(pattern, 'i')
  } catch {
    const words = fallbackMessage.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/)
      .filter(w => w.length > 3).slice(0, 3)
    pattern = `\\b(${words.join('|')})\\b`
    re = new RegExp(pattern, 'i')
  }
  return re.test(fallbackMessage.toLowerCase()) ? pattern : null
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/**
 * @param {string}   message        - original user message
 * @param {object[]} existingIntents - [{ name, description, pipeline_handler }] from DB
 * @param {string}   [subIntentHint] - sub_intent the LLM returned (optional signal)
 */
async function discoverNewIntent(message, existingIntents, subIntentHint = null) {
  try {
    console.log(`[IntentDiscoverer] Evaluating: "${message.slice(0, 60)}"${subIntentHint ? ` (sub_intent: ${subIntentHint})` : ''}`)

    const existingList = existingIntents
      .map(i => `  - ${i.name} | ${i.pipeline_handler || 'product'} | ${i.description}`)
      .join('\n')

    const response = await llm.chat.completions.create({
      model: LLM_MODELS.fast,
      messages: [
        { role: 'system', content: buildPrompt(existingList, subIntentHint) },
        { role: 'user',   content: `User message: "${message}"` },
      ],
      temperature: 0.2,
      max_tokens:  200,
    })

    const raw    = response.choices[0]?.message?.content?.trim() || ''
    const result = parseResponse(raw)

    if (!result) {
      console.log(`[IntentDiscoverer] Could not parse AI response for: "${message.slice(0, 60)}"`)
      return
    }

    // ── A: MERGE — add a pattern to an existing intent ────────────────────────
    if (result.action === 'merge') {
      const target = (result.target || '').toLowerCase().trim()
      const { rows } = await pgPool.query('SELECT name FROM intents WHERE name = $1', [target])
      if (rows.length === 0) {
        console.warn(`[IntentDiscoverer] Merge target "${target}" not found in DB — skipping`)
        return
      }

      const pattern = sanitisePattern(result.pattern, message)
      if (!pattern) {
        console.log(`[IntentDiscoverer] Merge: pattern did not match message — skipping pattern`)
        return
      }

      // Avoid duplicate patterns on the same intent
      const { rows: dup } = await pgPool.query(
        `SELECT id FROM intent_patterns WHERE intent_name = $1 AND lower(pattern) = lower($2)`,
        [target, pattern]
      )
      if (dup.length > 0) {
        console.log(`[IntentDiscoverer] Merge: duplicate pattern for "${target}" — skipping`)
        return
      }

      await pgPool.query(
        `INSERT INTO intent_patterns (intent_name, pattern, confidence, priority, source, note)
         VALUES ($1, $2, $3, $4, 'auto_discovered', $5)`,
        [target, pattern, 0.70, 45, `merged from: "${message.slice(0, 80)}"`]
      )
      await reloadIntentConfig()
      console.log(`[IntentDiscoverer] ✓ Merged into "${target}" → pattern: ${pattern}`)
      return
    }

    // ── B: CREATE — make a brand-new intent ───────────────────────────────────
    if (result.action === 'create') {
      const intentName = (result.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/__+/g, '_')
        .slice(0, 30)

      if (!isValidIntentName(intentName)) {
        console.warn(`[IntentDiscoverer] Invalid intent name "${intentName}" — skipping`)
        return
      }

      const handler = VALID_HANDLERS.has(result.pipeline_handler)
        ? result.pipeline_handler
        : 'product'

      // Race-condition guard
      const { rows: existing } = await pgPool.query(
        'SELECT name FROM intents WHERE name = $1', [intentName]
      )
      if (existing.length > 0) {
        console.log(`[IntentDiscoverer] Intent "${intentName}" already exists — skipping`)
        return
      }

      const pattern = sanitisePattern(result.pattern, message)

      await pgPool.query(
        `INSERT INTO intents (name, description, examples, source, pipeline_handler)
         VALUES ($1, $2, $3, 'auto_discovered', $4)
         ON CONFLICT (name) DO NOTHING`,
        [intentName, result.description, [message], handler]
      )

      if (pattern) {
        await pgPool.query(
          `INSERT INTO intent_patterns (intent_name, pattern, confidence, priority, source, note)
           VALUES ($1, $2, $3, $4, 'auto_discovered', $5)`,
          [intentName, pattern, 0.70, 45, `discovered from: "${message.slice(0, 80)}"`]
        )
      }

      await reloadIntentConfig()
      console.log(`[IntentDiscoverer] ✓ New intent created: "${intentName}" (handler: ${handler})`)
      console.log(`[IntentDiscoverer]   desc:    ${result.description}`)
      if (pattern) console.log(`[IntentDiscoverer]   pattern: ${pattern}`)
      return
    }

    console.log(`[IntentDiscoverer] Unknown action "${result.action}" — skipping`)
  } catch (err) {
    console.warn('[IntentDiscoverer] Failed:', err.message)
  }
}

module.exports = { discoverNewIntent }
