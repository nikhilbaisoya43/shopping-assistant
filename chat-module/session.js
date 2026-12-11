/**
 * chat-module/session.js
 *
 * Self-contained session store.
 * Primary:  Redis (any redis-compatible client)
 * Fallback: in-memory Map (single process, restarts clear sessions)
 *
 * Usage:
 *   const { createSessionStore } = require('./session')
 *   const store = createSessionStore({ redisClient, ttlSeconds: 3600 })
 *   await store.load(sessionId, userId)
 *   await store.save(sessionId, data)
 */

const { v4: uuidv4 } = require('uuid')

const _memory = new Map()

function createSessionStore({ redisClient = null, ttlSeconds = 3600 } = {}) {

  async function load(sessionId, userId = null) {
    const sid = sessionId || uuidv4()
    const key = `chat:session:${sid}`

    try {
      if (redisClient) {
        const raw = await redisClient.get(key)
        if (raw) return { ...JSON.parse(raw), sessionId: sid }
      } else if (_memory.has(key)) {
        return { ..._memory.get(key), sessionId: sid }
      }
    } catch { /* fall through to default */ }

    return { sessionId: sid, userId, state: null, currentContext: {}, createdAt: new Date().toISOString() }
  }

  async function save(sessionId, data) {
    const key = `chat:session:${sessionId}`
    const payload = { ...data, updatedAt: new Date().toISOString() }
    try {
      if (redisClient) {
        await redisClient.set(key, JSON.stringify(payload), { EX: ttlSeconds })
      } else {
        _memory.set(key, payload)
      }
    } catch { /* non-critical */ }
  }

  async function destroy(sessionId) {
    const key = `chat:session:${sessionId}`
    try {
      if (redisClient) await redisClient.del(key)
      else _memory.delete(key)
    } catch { /* non-critical */ }
  }

  return { load, save, destroy }
}

module.exports = { createSessionStore }
