/**
 * core/intentLearner.js  —  Self-improving intent layer
 *
 * Every time the LLM classifies an intent (because no DB pattern matched),
 * this module uses AI to extract a generalizable regex from the message
 * and saves it back to `intent_patterns` as source='auto_learned'.
 *
 * Next time a similar message arrives the DB pattern catches it immediately —
 * no LLM call, no latency, lower cost.  The system gets smarter with every
 * request it handles.
 *
 * Called fire-and-forget from intentDetection.js — never blocks the response.
 */

const { pgPool, llm, LLM_MODELS } = require('../config/connections')
const { reloadIntentConfig }       = require('./intentLoader')

const MIN_CONFIDENCE = 0.78   // don't learn from low-confidence LLM outputs
const LEARNED_PRIORITY = 45   // lower than seeded patterns (seeded: 50-100)
const CONFIDENCE_DISCOUNT = 0.08  // auto-learned confidence = LLM confidence − discount

const EXTRACTION_PROMPT = `You are a regex pattern designer for an intent detection system.

Given a user message and its confirmed intent, return ONE regex pattern that matches the KEY PHRASES that signal this intent.

STRICT RULES:
- Format: \\b(phrase1|phrase2|phrase3)\\b   — single group, alternation only
- Pick 2-4 short phrases (1-3 words each) that appear IN THE MESSAGE and signal the intent
- Do NOT chain multiple groups in sequence (no: \\b(a)\\b \\b(b)\\b)
- Do NOT use .*  or multi-step sequences
- Case-insensitive flag is applied automatically
- Return ONLY the regex string — no slashes, no flags, no explanation

Examples of GOOD patterns:
  \\b(needs new|looking to buy|wants to get)\\b
  \\b(starting school|back to school|school shopping)\\b
  \\b(gift for|buying for|present for)\\b`

// Stop-words that are too generic to be useful in patterns
const STOP_WORDS = new Set(['i','a','an','the','is','are','was','were','be','to','of','in',
  'for','on','with','at','by','from','my','your','me','we','it','its','this','that','and',
  'or','but','not','what','which','who','how','do','can','want','need','get'])

/**
 * Ask the LLM to extract a reusable regex from a single user message.
 * Falls back to a simple bigram pattern if the LLM output fails validation.
 */
async function extractPattern(message, intent) {
  const response = await llm.chat.completions.create({
    model: LLM_MODELS.fast,
    messages: [
      { role: 'system', content: EXTRACTION_PROMPT },
      { role: 'user',   content: `Message: "${message}"\nIntent: ${intent}\n\nRegex pattern:` },
    ],
    temperature: 0.1,
    max_tokens:  60,
  })

  const raw = (response.choices[0]?.message?.content?.trim() || '')
    .replace(/^\/|\/[gimsuy]*$/g, '')  // strip accidental slashes
    .trim()

  // Quick check: if it looks like it has multiple sequential groups, reject early
  if ((raw.match(/\\b/g) || []).length > 2) return buildFallbackPattern(message)

  return raw
}

/**
 * Fallback: build a simple \\b(phrase1|phrase2)\\b from the most distinctive
 * consecutive word pairs in the message.
 */
function buildFallbackPattern(message) {
  const words = message.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w))

  if (words.length === 0) return null

  // Take up to 3 meaningful words and build alternation
  const picks = words.slice(0, 3)
  return `\\b(${picks.join('|')})\\b`
}

/**
 * Check whether the new pattern is already represented in the DB.
 * Exact-match check is cheap and prevents trivial duplicates.
 */
async function isDuplicate(intentName, pattern) {
  const { rows } = await pgPool.query(
    `SELECT id FROM intent_patterns
     WHERE intent_name = $1 AND lower(pattern) = lower($2)`,
    [intentName, pattern]
  )
  return rows.length > 0
}

/**
 * Main entry point — called fire-and-forget from intentDetection.js
 *
 * @param {string} message    - the original user message
 * @param {string} intent     - LLM-assigned intent name
 * @param {number} confidence - LLM confidence (0-1)
 */
async function learnFromMessage(message, intent, confidence) {
  if (confidence < MIN_CONFIDENCE) return
  console.log(`[IntentLearner] Learning from: "${message.slice(0, 60)}" → ${intent} (${confidence})`)

  try {
    // 1. Ask AI to generate a regex for this message
    const pattern = await extractPattern(message, intent)
    console.log(`[IntentLearner] Extracted pattern: "${pattern}"`)

    if (!pattern || pattern.length < 4) {
      console.warn('[IntentLearner] Pattern too short or empty — skipping')
      return
    }

    // 2. Validate the regex compiles
    let re
    try {
      re = new RegExp(pattern, 'i')
    } catch (e) {
      console.warn(`[IntentLearner] Invalid regex "${pattern}": ${e.message}`)
      return
    }

    // 3. Pattern must match the triggering message — if not, try fallback
    let finalPattern = pattern
    if (!re.test(message.toLowerCase())) {
      console.warn(`[IntentLearner] Pattern did not match — trying fallback`)
      finalPattern = buildFallbackPattern(message)
      if (!finalPattern) return
      try { new RegExp(finalPattern, 'i') } catch { return }
      if (!new RegExp(finalPattern, 'i').test(message.toLowerCase())) return
    }

    // 4. Avoid exact duplicates
    if (await isDuplicate(intent, finalPattern)) {
      console.log(`[IntentLearner] Duplicate pattern — skipping`)
      return
    }

    // 5. Persist as auto-learned pattern
    const learnedConfidence = parseFloat((confidence - CONFIDENCE_DISCOUNT).toFixed(2))
    await pgPool.query(
      `INSERT INTO intent_patterns
         (intent_name, pattern, confidence, priority, source, note)
       VALUES ($1, $2, $3, $4, 'auto_learned', $5)`,
      [
        intent,
        finalPattern,
        Math.max(0.60, learnedConfidence),
        LEARNED_PRIORITY,
        `learned from: "${message.slice(0, 80)}"`,
      ]
    )

    // 6. Reload so the new pattern is active within seconds
    await reloadIntentConfig()
    console.log(`[IntentLearner] ✓ Saved  ${intent}  →  ${finalPattern}  (conf: ${learnedConfidence})`)
  } catch (err) {
    console.warn('[IntentLearner] Failed:', err.message)
  }
}

module.exports = { learnFromMessage }
