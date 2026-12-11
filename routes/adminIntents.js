/**
 * routes/adminIntents.js
 *
 * Admin API for managing intent patterns at runtime.
 * Changes take effect within CACHE_TTL (5 min) or instantly via /reload.
 *
 * Endpoints:
 *   GET    /admin/intents                  — all intents with pattern counts
 *   GET    /admin/intents/patterns         — all patterns with hit counts
 *   POST   /admin/intents/patterns         — add a new pattern
 *   PATCH  /admin/intents/patterns/:id     — update pattern (confidence, active, etc.)
 *   DELETE /admin/intents/patterns/:id     — deactivate a pattern
 *   POST   /admin/intents/test             — test a message against current patterns
 *   POST   /admin/intents/reload           — force cache reload from DB
 *   GET    /admin/intents/prompt           — get current LLM system prompt
 *   PUT    /admin/intents/prompt           — update LLM system prompt
 */

const express = require('express')
const router  = express.Router()

const { pgPool }                              = require('../config/connections')
const { getIntentConfig, reloadIntentConfig } = require('../core/intentLoader')
const { detectIntent }                        = require('../core/intentDetection')

// ── GET /admin/intents ────────────────────────────────────────────────────────
router.get('/', async (_req, res) => {
  try {
    const result = await pgPool.query(`
      SELECT
        i.name, i.description, i.active,
        COUNT(ip.id)           AS pattern_count,
        SUM(ip.hit_count)      AS total_hits,
        COUNT(ip.id) FILTER (WHERE ip.active = false) AS disabled_patterns
      FROM intents i
      LEFT JOIN intent_patterns ip ON ip.intent_name = i.name
      GROUP BY i.name, i.description, i.active
      ORDER BY total_hits DESC NULLS LAST
    `)
    res.json(result.rows)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/intents/patterns ───────────────────────────────────────────────
router.get('/patterns', async (req, res) => {
  try {
    const { intent } = req.query
    const where = intent ? `WHERE ip.intent_name = $1` : ''
    const params = intent ? [intent] : []

    const result = await pgPool.query(`
      SELECT ip.id, ip.intent_name, ip.pattern, ip.confidence,
             ip.priority, ip.hit_count, ip.active, ip.note, ip.created_at
      FROM intent_patterns ip
      ${where}
      ORDER BY ip.priority DESC, ip.confidence DESC
    `, params)
    res.json(result.rows)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /admin/intents/patterns ──────────────────────────────────────────────
router.post('/patterns', async (req, res) => {
  const { intent_name, pattern, confidence = 0.80, priority = 50, note } = req.body

  if (!intent_name || !pattern) {
    return res.status(400).json({ error: 'intent_name and pattern are required' })
  }

  // Validate regex
  try { new RegExp(pattern, 'i') } catch {
    return res.status(400).json({ error: 'pattern is not a valid regex' })
  }

  // Validate intent exists
  const intentCheck = await pgPool.query('SELECT name FROM intents WHERE name = $1', [intent_name])
  if (intentCheck.rows.length === 0) {
    return res.status(400).json({ error: `Unknown intent: ${intent_name}` })
  }

  try {
    const result = await pgPool.query(
      `INSERT INTO intent_patterns (intent_name, pattern, confidence, priority, note)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [intent_name, pattern, confidence, priority, note]
    )
    await reloadIntentConfig()   // apply immediately
    res.status(201).json(result.rows[0])
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── PATCH /admin/intents/patterns/:id ────────────────────────────────────────
router.patch('/patterns/:id', async (req, res) => {
  const { id } = req.params
  const allowed = ['pattern', 'confidence', 'priority', 'active', 'note']
  const updates = []
  const values  = []
  let i = 1

  for (const field of allowed) {
    if (req.body[field] !== undefined) {
      if (field === 'pattern') {
        try { new RegExp(req.body[field], 'i') } catch {
          return res.status(400).json({ error: 'pattern is not a valid regex' })
        }
      }
      updates.push(`${field} = $${i}`)
      values.push(req.body[field])
      i++
    }
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No valid fields to update' })
  }

  try {
    values.push(id)
    const result = await pgPool.query(
      `UPDATE intent_patterns SET ${updates.join(', ')} WHERE id = $${i} RETURNING *`,
      values
    )
    if (result.rows.length === 0) return res.status(404).json({ error: 'Pattern not found' })

    await reloadIntentConfig()
    res.json(result.rows[0])
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── DELETE /admin/intents/patterns/:id ───────────────────────────────────────
router.delete('/patterns/:id', async (req, res) => {
  try {
    const result = await pgPool.query(
      `UPDATE intent_patterns SET active = false WHERE id = $1 RETURNING *`,
      [req.params.id]
    )
    if (result.rows.length === 0) return res.status(404).json({ error: 'Pattern not found' })

    await reloadIntentConfig()
    res.json({ disabled: true, pattern: result.rows[0] })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /admin/intents/test ──────────────────────────────────────────────────
// Test how a message would be classified right now (shows which pattern matched)
router.post('/test', async (req, res) => {
  const { message } = req.body
  if (!message) return res.status(400).json({ error: 'message is required' })

  try {
    const result = await detectIntent(message, {})
    res.json({ message, result })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /admin/intents/reload ────────────────────────────────────────────────
router.post('/reload', async (_req, res) => {
  try {
    const config = await reloadIntentConfig()
    res.json({ ok: true, patterns_loaded: config.patterns.length })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /admin/intents/prompt ─────────────────────────────────────────────────
router.get('/prompt', async (_req, res) => {
  try {
    const result = await pgPool.query(
      `SELECT * FROM system_prompts WHERE key = 'intent_detection'`
    )
    res.json(result.rows[0] || null)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── PUT /admin/intents/prompt ─────────────────────────────────────────────────
router.put('/prompt', async (req, res) => {
  const { prompt } = req.body
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'prompt string is required' })
  }

  try {
    const result = await pgPool.query(
      `UPDATE system_prompts
       SET prompt = $1, version = version + 1, updated_at = NOW()
       WHERE key = 'intent_detection'
       RETURNING *`,
      [prompt]
    )
    await reloadIntentConfig()
    res.json(result.rows[0])
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
