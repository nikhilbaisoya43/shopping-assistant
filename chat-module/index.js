/**
 * chat-module/index.js
 *
 * Drop-in Express router for any project that needs a chat backend.
 * The message handler is fully injectable — plug in any AI pipeline.
 *
 * ─── Usage ───────────────────────────────────────────────────────────────────
 *
 *   const chatRouter = require('./chat-module')
 *   const { MongoClient } = require('mongodb')
 *   const { createClient } = require('redis')
 *
 *   const mongo = new MongoClient(process.env.MONGODB)
 *   await mongo.connect()
 *
 *   const redis = createClient({ url: process.env.REDIS_URL })
 *   await redis.connect()
 *
 *   app.use('/chat', chatRouter({
 *     mongoClient: mongo,
 *     redisClient: redis,          // optional — falls back to memory
 *     dbName:      'my_chat_db',   // optional — default: 'shopping_chat'
 *     ttlSeconds:  3600,           // optional — session TTL
 *
 *     // Your AI / pipeline handler — receives message + session context,
 *     // returns { message, products?, options? }
 *     onMessage: async ({ message, sessionId, userId, session, history }) => {
 *       return { message: 'Hello from my pipeline!', products: [], options: [] }
 *     },
 *   }))
 *
 * ─── Endpoints mounted under your prefix ─────────────────────────────────────
 *   GET  /session           — create or resume a session
 *   POST /message           — send a message, get { message, products, options }
 *   POST /message/stream    — same but SSE token stream
 *   GET  /history           — fetch message history for UI restore
 *   POST /feedback          — save thumbs-up / thumbs-down
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express = require('express')
const { v4: uuidv4 } = require('uuid')
const { createSessionStore } = require('./session')
const { createHistoryStore  } = require('./history')

function chatRouter({
  mongoClient    = null,
  getDb          = null, // async () => db — alternative to mongoClient
  redisClient    = null,
  dbName         = 'shopping_chat',
  ttlSeconds     = 3600,
  skipAutoSave   = false,
  onMessage,
  onStream       = null,
  onFeedback     = null,
} = {}) {

  if (typeof onMessage !== 'function') {
    throw new Error('chat-module: onMessage handler is required')
  }

  const sessions = createSessionStore({ redisClient, ttlSeconds })
  const history  = createHistoryStore({ mongoClient, getDb, dbName })
  const router   = express.Router()

  // ── GET /session ───────────────────────────────────────────────────────────
  router.get('/session', async (req, res) => {
    try {
      const sessionId = req.query.sessionId || uuidv4()
      const userId    = req.query.userId    || null
      const session   = await sessions.load(sessionId, userId)
      res.json({ sessionId, session })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // ── GET /history ───────────────────────────────────────────────────────────
  router.get('/history', async (req, res) => {
    const { sessionId, limit } = req.query
    if (!sessionId) return res.status(400).json({ error: 'sessionId is required' })
    try {
      const messages = await history.get(sessionId, parseInt(limit) || 50)
      res.json({ messages })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // ── POST /message ──────────────────────────────────────────────────────────
  router.post('/message', async (req, res) => {
    const { message, sessionId: sid, userId } = req.body
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'message is required' })
    }

    const sessionId = sid || uuidv4()

    try {
      const [session, ctx] = await Promise.all([
        sessions.load(sessionId, userId),
        history.getContext(sessionId, 6),
      ])

      const result = await onMessage({ message, sessionId, userId, session, history: ctx })

      if (!skipAutoSave) {
        await Promise.all([
          history.save(sessionId, userId, 'user',      message),
          history.save(sessionId, userId, 'assistant', result.message),
          sessions.save(sessionId, {
            ...session,
            currentContext: { ...session.currentContext, lastQuery: message },
          }),
        ])
      }

      res.json(result)
    } catch (err) {
      console.error('[chat-module /message]', err)
      res.status(500).json({ message: 'Something went wrong. Please try again.', error: err.message })
    }
  })

  // ── POST /message/stream ───────────────────────────────────────────────────
  router.post('/message/stream', async (req, res) => {
    const { message, sessionId: sid, userId } = req.body
    if (!message) return res.status(400).json({ error: 'message is required' })

    const sessionId = sid || uuidv4()

    res.setHeader('Content-Type',  'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection',    'keep-alive')
    res.flushHeaders()

    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)

    try {
      const [session, ctx] = await Promise.all([
        sessions.load(sessionId, userId),
        history.getContext(sessionId, 6),
      ])

      // If a streaming handler is provided, use it
      if (onStream) {
        let fullText = ''
        for await (const chunk of onStream({ message, sessionId, userId, session, history: ctx })) {
          if (chunk.type === 'token') { fullText += chunk.text }
          send(chunk)
        }
        send({ type: 'done', sessionId })
        res.end()
        if (!skipAutoSave) {
          await Promise.all([
            history.save(sessionId, userId, 'user',      message),
            history.save(sessionId, userId, 'assistant', fullText),
          ])
        }
        return
      }

      // Fallback: call onMessage and emit response as single token
      const result = await onMessage({ message, sessionId, userId, session, history: ctx })
      send({ type: 'token', text: result.message })
      if (result.products?.length) send({ type: 'products', products: result.products })
      send({ type: 'done', sessionId })
      res.end()
      if (!skipAutoSave) {
        await Promise.all([
          history.save(sessionId, userId, 'user',      message),
          history.save(sessionId, userId, 'assistant', result.message),
        ])
      }
    } catch (err) {
      console.error('[chat-module /message/stream]', err)
      send({ type: 'error', message: err.message })
      res.end()
    }
  })

  // ── POST /feedback ─────────────────────────────────────────────────────────
  router.post('/feedback', async (req, res) => {
    const { sessionId, userId, rating, comment } = req.body
    if (!sessionId || !rating) {
      return res.status(400).json({ error: 'sessionId and rating are required' })
    }
    try {
      if (onFeedback) await onFeedback({ sessionId, userId, rating, comment })
      res.json({ ok: true })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  return router
}

module.exports = chatRouter
