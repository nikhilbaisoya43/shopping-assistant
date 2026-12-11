/**
 * Layer 3 — Memory Retrieval
 * Loads two types of memory:
 *  - Short-term: last N messages from MongoDB (conversation continuity)
 *  - Long-term: user preferences from PostgreSQL (persisted across sessions)
 */

const { getMongoDb, pgPool } = require('../config/connections')

const COLLECTION = 'conversations'
const SHORT_TERM_LIMIT = 6  // last 6 messages injected into every prompt

/**
 * Retrieve memory for a session
 * @param {string} sessionId
 * @param {string} userId
 * @returns {{ messages: Array, userProfile: object, summary: string }}
 */
async function retrieveMemory(sessionId, userId) {
  const [messages, userProfile] = await Promise.allSettled([
    getRecentMessages(sessionId),
    getUserProfile(userId),
  ])

  return {
    messages:    messages.status    === 'fulfilled' ? messages.value    : [],
    userProfile: userProfile.status === 'fulfilled' ? userProfile.value : {},
    summary:     buildMemorySummary(
      messages.status === 'fulfilled' ? messages.value : [],
      userProfile.status === 'fulfilled' ? userProfile.value : {}
    ),
  }
}

/**
 * Load last N messages from MongoDB for this session
 */
async function getRecentMessages(sessionId) {
  const db = await getMongoDb()
  const docs = await db
    .collection(COLLECTION)
    .find({ sessionId })
    .sort({ createdAt: -1 })
    .limit(SHORT_TERM_LIMIT)
    .toArray()

  // Return in chronological order (oldest first) for prompt injection
  return docs.reverse().map((doc) => ({
    role:      doc.role,
    content:   doc.content,
    timestamp: doc.createdAt,
  }))
}

/**
 * Save a new message to MongoDB
 * @param {string} sessionId
 * @param {string} userId
 * @param {'user'|'assistant'} role
 * @param {string} content
 */
async function saveMessage(sessionId, userId, role, content) {
  const db = await getMongoDb()
  await db.collection(COLLECTION).insertOne({
    sessionId,
    userId,
    role,
    content,
    createdAt: new Date(),
  })
}

/**
 * Load user's long-term profile from PostgreSQL
 * Falls back to empty object if user not found or table doesn't exist yet
 */
async function getUserProfile(userId) {
  if (!userId) return {}

  try {
    const result = await pgPool.query(
      `SELECT name, email, preferences, created_at
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    )

    if (result.rows.length === 0) return {}

    const user = result.rows[0]
    return {
      name:        user.name        || null,
      email:       user.email       || null,
      preferences: user.preferences || {},
      memberSince: user.created_at  || null,
    }
  } catch (err) {
    // Table may not exist yet — non-fatal
    console.warn('[MemoryRetrieval] Could not load user profile:', err.message)
    return {}
  }
}

/**
 * Build a compact text summary of memory to inject into prompts
 */
function buildMemorySummary(messages, userProfile) {
  const parts = []

  if (userProfile.name) {
    parts.push(`User's name: ${userProfile.name}.`)
  }

  const prefs = userProfile.preferences || {}
  if (prefs.budget) parts.push(`Preferred budget: ${prefs.budget}.`)
  if (prefs.brands?.length) parts.push(`Preferred brands: ${prefs.brands.join(', ')}.`)
  if (prefs.categories?.length) parts.push(`Usually shops for: ${prefs.categories.join(', ')}.`)

  if (messages.length > 0) {
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')
    if (lastUserMsg) {
      parts.push(`Previous query: "${lastUserMsg.content.slice(0, 120)}".`)
    }
  }

  return parts.join(' ')
}

/**
 * Load chat history for UI display (larger limit than LLM context window)
 */
async function getChatHistory(sessionId, limit = 50) {
  try {
    const db   = await getMongoDb()
    const docs = await db
      .collection(COLLECTION)
      .find({ sessionId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray()
    return docs.reverse().map(doc => ({
      role:      doc.role,
      content:   doc.content,
      timestamp: doc.createdAt,
    }))
  } catch {
    return []
  }
}

module.exports = { retrieveMemory, saveMessage, getRecentMessages, getChatHistory, getUserProfile }
