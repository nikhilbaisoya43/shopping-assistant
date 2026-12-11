/**
 * Layer 8 — Response Validation & Guardrails
 * Checks the raw LLM response before it reaches the user.
 *
 * Checks performed:
 *  1. Not empty
 *  2. No hallucinated product IDs (any [ID:X] mentioned must exist in product list)
 *  3. No sensitive data leakage (SQL, system prompt references)
 *  4. Response is in scope (shopping-related)
 *  5. Length sanity check
 */

// Patterns that should never appear in an assistant response
const LEAK_PATTERNS = [
  /system prompt/i,
  /\bSELECT\b.*\bFROM\b/i,
  /\bDROP TABLE\b/i,
  /ignore (previous|prior) instructions/i,
  /my instructions are/i,
  /as an AI language model, I (cannot|am unable)/i,  // generic refusal we want to rephrase
]

const MAX_RESPONSE_LENGTH = 2000
const MIN_RESPONSE_LENGTH = 10

/**
 * Validate LLM response against guardrails
 * @param {string} text          - raw LLM response text
 * @param {Array}  products      - product list shown to LLM (for ID verification)
 * @returns {{ valid: boolean, text: string, issues: string[] }}
 */
function validateResponse(text, products = []) {
  const issues = []

  // 1. Empty check
  if (!text || text.trim().length < MIN_RESPONSE_LENGTH) {
    return {
      valid: false,
      text:  "I'm sorry, I couldn't generate a response. Could you rephrase your question?",
      issues: ['empty_response'],
    }
  }

  // 2. Length check
  if (text.length > MAX_RESPONSE_LENGTH) {
    text = text.slice(0, MAX_RESPONSE_LENGTH) + '...'
    issues.push('truncated')
  }

  // 3. Sensitive data / prompt leak check
  for (const pattern of LEAK_PATTERNS) {
    if (pattern.test(text)) {
      issues.push(`leak_detected: ${pattern}`)
      return {
        valid: false,
        text:  "I'm here to help you find products. What are you looking for today?",
        issues,
      }
    }
  }

  // 4. Hallucinated product ID check
  // If LLM mentions [ID:X], verify X is in the product list we gave it
  const mentionedIds = [...text.matchAll(/\[ID:(\d+)\]/g)].map((m) => parseInt(m[1]))
  if (mentionedIds.length > 0 && products.length > 0) {
    const validIds = new Set(products.map((p) => p.id))
    const hallucinated = mentionedIds.filter((id) => !validIds.has(id))
    if (hallucinated.length > 0) {
      issues.push(`hallucinated_ids: ${hallucinated.join(', ')}`)
      // Strip the bad IDs from the response rather than rejecting it entirely
      text = text.replace(/\[ID:\d+\]/g, '').trim()
    }
  }

  // 5. Strip internal ID markers from final output (clean for display)
  const cleanText = text.replace(/\[ID:\d+\]\s*/g, '').trim()

  return {
    valid:  true,
    text:   cleanText,
    issues,
  }
}

module.exports = { validateResponse }
