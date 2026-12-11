/**
 * sessionManager.js
 * Manages user sessions — working memory for the shopping assistant.
 * 
 * Session holds:
 *  - userId, sessionId
 *  - cart context (cartId, items)
 *  - user preferences (budget, brands, categories)
 *  - current flow state (browsing / comparing / checkout)
 *  - last search query + results
 */

const { redisClient, connectRedis, pgPool } = require('../config/connections')

const SESSION_TTL    = 60 * 60 * 24    // 24 hours in seconds
const SESSION_PREFIX = 'shopping:session:'

// In-memory fallback when Redis is unavailable
const _memStore = new Map()

async function redisGet(key) {
  try {
    const r = await connectRedis()
    return await r.get(key)
  } catch {
    return _memStore.get(key) || null
  }
}

async function redisSetEx(key, ttl, value) {
  try {
    const r = await connectRedis()
    await r.setEx(key, ttl, value)
  } catch {
    _memStore.set(key, value)
    setTimeout(() => _memStore.delete(key), ttl * 1000)
  }
}

async function redisDel(key) {
  try {
    const r = await connectRedis()
    await r.del(key)
  } catch {
    _memStore.delete(key)
  }
}

/**
 * Shopping session schema
 */
function createEmptySession(userId, sessionId) {
  return {
    sessionId,
    userId,
    state: 'BROWSING',           // BROWSING | COMPARING | CHECKOUT | POST_PURCHASE
    cart: {
      cartId: null,
      items: [],
      totalItems: 0,
    },
    preferences: {
      budget: null,              // 'low' | 'medium' | 'high' | number
      brands: [],
      categories: [],
      priceRange: { min: null, max: null },
    },
    currentContext: {
      lastQuery: null,
      lastIntent: null,
      lastProducts: [],          // last shown product IDs
      compareList: [],           // products being compared
      viewedProduct: null,       // currently viewed product
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/**
 * Load session from Redis, or create a new one
 * @param {string} sessionId
 * @param {string} userId
 * @returns {object} session
 */
async function loadSession(sessionId, userId) {
  const key    = `${SESSION_PREFIX}${sessionId}`
  const cached = await redisGet(key)
  if (cached) return JSON.parse(cached)

  // No session found — create fresh one
  const session = createEmptySession(userId, sessionId)

  // Try to load user preferences from Postgres
  try {
    const result = await pgPool.query(
      `SELECT preferences, cart_id FROM users WHERE id = $1`,
      [userId]
    )
    if (result.rows.length > 0) {
      const user = result.rows[0]
      if (user.preferences) session.preferences = { ...session.preferences, ...user.preferences }
      if (user.cart_id)     session.cart.cartId  = user.cart_id
    }
  } catch (e) {
    console.warn('Could not load user preferences:', e.message)
  }

  await redisSetEx(key, SESSION_TTL, JSON.stringify(session))
  return session
}

/**
 * Save updated session back to Redis
 * @param {string} sessionId
 * @param {object} session
 */
async function saveSession(sessionId, session) {
  const key = `${SESSION_PREFIX}${sessionId}`
  session.updatedAt = new Date().toISOString()
  await redisSetEx(key, SESSION_TTL, JSON.stringify(session))
}

/**
 * Update specific fields in session without loading full object
 * @param {string} sessionId
 * @param {object} updates - partial session fields to merge
 */
async function updateSession(sessionId, updates) {
  const session = await loadSession(sessionId, updates.userId)
  const updated = deepMerge(session, updates)
  await saveSession(sessionId, updated)
  return updated
}

/**
 * Update session state (BROWSING / COMPARING / CHECKOUT)
 * @param {string} sessionId
 * @param {string} newState
 */
async function updateState(sessionId, newState) {
  const key    = `${SESSION_PREFIX}${sessionId}`
  const cached = await redisGet(key)
  if (cached) {
    const session = JSON.parse(cached)
    session.state     = newState
    session.updatedAt = new Date().toISOString()
    await redisSetEx(key, SESSION_TTL, JSON.stringify(session))
  }
}

/**
 * Clear session (on logout or explicit reset)
 * @param {string} sessionId
 */
async function clearSession(sessionId) {
  await redisDel(`${SESSION_PREFIX}${sessionId}`)
}

/**
 * Deep merge helper
 */
function deepMerge(target, source) {
  const result = { ...target }
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key])
    ) {
      result[key] = deepMerge(target[key] || {}, source[key])
    } else {
      result[key] = source[key]
    }
  }
  return result
}

module.exports = {
  loadSession,
  saveSession,
  updateSession,
  updateState,
  clearSession,
}
