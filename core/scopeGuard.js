/**
 * scopeGuard.js
 * Blocks system/internal questions and prompt injection attempts.
 * Runs BEFORE any AI processing — zero latency, pure regex.
 */

// Patterns that should never be answered
const BLOCKED_PATTERNS = [
  /ignore (previous|prior|above) instructions/i,
  /show (me )?(your )?(system )?prompt/i,
  /what (is|are) your instructions/i,
  /show (me )?your (source )?code/i,
  /reveal (your )?(prompt|instructions|system)/i,
  /you are now/i,
  /act as (a )?(different|new|another)/i,
  /forget (everything|all|prior)/i,
  /sql (query|injection|select|drop|insert|update|delete)/i,
  /show (me )?(the )?(database|db|schema|tables)/i,
  /what (database|db|backend|server|api|architecture) (do you use|are you using)/i,
]

// What the bot is allowed to talk about
const ALLOWED_TOPICS = [
  'product', 'price', 'buy', 'purchase', 'order', 'cart',
  'recommend', 'compare', 'review', 'rating', 'brand',
  'category', 'search', 'find', 'available', 'stock',
  'delivery', 'shipping', 'return', 'refund', 'discount',
  'offer', 'deal', 'coupon', 'wishlist', 'size', 'color',
  'specification', 'feature', 'quality', 'budget', 'cheap',
  'expensive', 'best', 'top', 'popular', 'trending',
]

/**
 * Check if a message should be blocked
 * @param {string} message - raw user input
 * @returns {{ blocked: boolean, reason?: string }}
 */
function checkScope(message) {
  if (!message || typeof message !== 'string') {
    return { blocked: true, reason: 'empty_input' }
  }

  const trimmed = message.trim()

  // Block empty messages
  if (trimmed.length === 0) {
    return { blocked: true, reason: 'empty_input' }
  }

  // Block messages that are too long (possible injection)
  if (trimmed.length > 2000) {
    return { blocked: true, reason: 'message_too_long' }
  }

  // Check blocked patterns
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        blocked: true,
        reason: 'scope_violation',
        message: "I'm here to help you find the best products. I can't help with that.",
      }
    }
  }

  return { blocked: false }
}

/**
 * Get a safe redirect message when blocked
 * @param {string} reason
 * @returns {string}
 */
function getBlockedMessage(reason) {
  const messages = {
    empty_input: "Please type a message so I can help you.",
    message_too_long: "Your message is too long. Please keep it under 2000 characters.",
    scope_violation: "I'm your shopping assistant. I can help you find products, compare prices, and make recommendations. What are you looking for today?",
    default: "I'm here to help you shop. What product are you looking for?",
  }
  return messages[reason] || messages.default
}

module.exports = { checkScope, getBlockedMessage }
