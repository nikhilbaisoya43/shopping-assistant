/**
 * Layer 10 — Learning & Feedback Loop
 * Logs every interaction asynchronously (fire-and-forget).
 * Captures explicit feedback (like/dislike) and implicit signals
 * (products clicked, cart adds) to improve rankings over time.
 *
 * Collections used in MongoDB:
 *  - interactions   — one doc per message exchange
 *  - product_clicks — tracks which products users engage with
 *  - feedback       — explicit thumbs up/down
 */

const { getMongoDb } = require('../config/connections')

/**
 * Log a completed interaction (non-blocking)
 * Call this AFTER the response is sent — never await it in the request path.
 *
 * @param {object} params
 * @param {string}  params.sessionId
 * @param {string}  params.userId
 * @param {string}  params.query        - raw user message
 * @param {string}  params.intent
 * @param {object}  params.context      - extracted context
 * @param {Array}   params.products     - products shown in response
 * @param {string}  params.response     - final text response
 * @param {object}  params.usage        - LLM token usage
 * @param {string}  params.tier         - 'fast' | 'standard'
 */
function logInteraction(params) {
  // Fire-and-forget — errors are swallowed to never block the user
  _writeInteraction(params).catch((err) => {
    console.warn('[FeedbackLoop] Failed to log interaction:', err.message)
  })
}

async function _writeInteraction({ sessionId, userId, query, intent, context, products, response, usage, tier }) {
  const db = await getMongoDb()

  await db.collection('interactions').insertOne({
    sessionId,
    userId,
    query,
    intent,
    context,
    productsShown: (products || []).map((p) => ({ id: p.id, name: p.name, price: p.price })),
    responseLength: response?.length || 0,
    llmUsage: usage || {},
    llmTier:  tier  || 'standard',
    createdAt: new Date(),
  })
}

/**
 * Save explicit user feedback (thumbs up / thumbs down)
 * @param {string} sessionId
 * @param {string} userId
 * @param {string} interactionId  - MongoDB _id of the interaction
 * @param {'helpful'|'not_helpful'} rating
 * @param {string} [comment]
 */
async function saveFeedback(sessionId, userId, interactionId, rating, comment = null) {
  const db = await getMongoDb()

  await db.collection('feedback').insertOne({
    sessionId,
    userId,
    interactionId,
    rating,
    comment,
    createdAt: new Date(),
  })
}

/**
 * Log a product click / engagement signal
 * Called when user clicks "View Product", "Add to Cart", etc.
 * @param {string} sessionId
 * @param {string} userId
 * @param {number} productId
 * @param {string} action   - 'view' | 'add_to_cart' | 'compare' | 'wishlist'
 */
async function logProductEngagement(sessionId, userId, productId, action) {
  const db = await getMongoDb()

  await db.collection('product_clicks').insertOne({
    sessionId,
    userId,
    productId,
    action,
    createdAt: new Date(),
  })
}

/**
 * Get top-performing products by engagement (for ranking boost)
 * Used by productMatcher to up-rank popular items
 * @param {number} limit
 * @returns {Array<{ productId: number, score: number }>}
 */
async function getEngagementScores(limit = 50) {
  try {
    const db = await getMongoDb()

    const pipeline = [
      {
        $group: {
          _id: '$productId',
          total: { $sum: 1 },
          cartAdds: {
            $sum: { $cond: [{ $eq: ['$action', 'add_to_cart'] }, 3, 0] },
          },
          views: {
            $sum: { $cond: [{ $eq: ['$action', 'view'] }, 1, 0] },
          },
        },
      },
      {
        $addFields: { score: { $add: ['$cartAdds', '$views'] } },
      },
      { $sort: { score: -1 } },
      { $limit: limit },
      { $project: { productId: '$_id', score: 1, _id: 0 } },
    ]

    return await db.collection('product_clicks').aggregate(pipeline).toArray()
  } catch {
    return []
  }
}

module.exports = { logInteraction, saveFeedback, logProductEngagement, getEngagementScores }
