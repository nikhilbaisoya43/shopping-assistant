/**
 * chat-module/history.js
 *
 * Self-contained MongoDB message store.
 * Saves every user/assistant message and retrieves them for UI display
 * and LLM context injection.
 *
 * Usage:
 *   const { createHistoryStore } = require('./history')
 *   const history = createHistoryStore({ mongoClient, dbName: 'my_chat' })
 *   await history.save(sessionId, userId, 'user', 'Hello')
 *   const msgs = await history.get(sessionId, 50)
 *   const ctx  = await history.getContext(sessionId, 6)   // for LLM prompt
 */

const COLLECTION = 'conversations'

function createHistoryStore({ mongoClient, getDb, dbName = 'shopping_chat' } = {}) {
  // Accept either a raw MongoClient (mongoClient.db(name)) or an async getDb() function
  async function db() {
    if (getDb) return getDb()
    if (!mongoClient) throw new Error('chat-module/history: provide mongoClient or getDb')
    return mongoClient.db(dbName)
  }

  async function save(sessionId, userId, role, content) {
    try {
      await (await db()).collection(COLLECTION).insertOne({
        sessionId,
        userId:    userId || null,
        role,
        content,
        createdAt: new Date(),
      })
    } catch { /* non-critical — don't break the response */ }
  }

  // For UI display — returns up to `limit` messages in chronological order
  async function get(sessionId, limit = 50) {
    try {
      const docs = await (await db())
        .collection(COLLECTION)
        .find({ sessionId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
      return docs.reverse().map(d => ({
        role:      d.role,
        content:   d.content,
        timestamp: d.createdAt,
      }))
    } catch {
      return []
    }
  }

  // For LLM context — smaller window, chronological, no timestamp
  async function getContext(sessionId, limit = 6) {
    try {
      const docs = await (await db())
        .collection(COLLECTION)
        .find({ sessionId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
      return docs.reverse().map(d => ({ role: d.role, content: d.content }))
    } catch {
      return []
    }
  }

  return { save, get, getContext }
}

module.exports = { createHistoryStore }
