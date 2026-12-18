/**
 * index.js — Express server
 *
 * Endpoints:
 *   GET  /health            — DB connection health check
 *   GET  /chat/session      — create or load a session
 *   POST /chat/message      — handle a user message (full pipeline)
 *   POST /chat/message/stream — same but streams LLM tokens via SSE
 *   POST /chat/feedback     — save explicit like/dislike feedback
 *   POST /chat/engagement   — log product click / cart add signal
 */

require('dotenv').config({ path: '.env.local' })

const express = require('express')
const path    = require('path')
const cors    = require('cors')

const { checkConnections, getMongoDb, redisClient, connectRedis } = require('./config/connections')
const { handleMessage }          = require('./layers')
const { saveFeedback, logProductEngagement } = require('./core/feedbackLoop')
const { checkScope, getBlockedMessage }      = require('./core/scopeGuard')
const { scrapeBySchema }                     = require('./products/scraper')
const { preloadIntentConfig }                = require('./core/intentLoader')
const adminIntentsRouter                     = require('./routes/adminIntents')
const productUploadRouter                    = require('./routes/productUpload')
const productEmbedRouter                     = require('./routes/productEmbed')
const chatRouter                             = require('./chat-module')

// Pipeline imports for the shopping stream handler
const { assemblePrompt }    = require('./core/promptAssembly')
const { detectIntent }      = require('./core/intentDetection')
const { extractContext }    = require('./core/contextExtraction')
const { loadSession, saveSession }    = require('./core/sessionManager')
const { retrieveMemory, saveMessage } = require('./core/memoryRetrieval')
const { retrieveKnowledge } = require('./core/knowledgeRetrieval')
const { matchProducts }     = require('./core/productMatcher')
const { callLLMStream }     = require('./core/llmRouter')
const { validateResponse }  = require('./core/responseValidator')
const { logInteraction }    = require('./core/feedbackLoop')

// ── Shopping pipeline handlers ─────────────────────────────────────────────────

function shoppingMessage({ message, sessionId, userId }) {
  const guard = checkScope(message)
  if (guard.blocked) {
    return Promise.resolve({ message: getBlockedMessage(guard.reason), products: [], options: [] })
  }
  return handleMessage({ message, sessionId, userId })
}

async function* shoppingStream({ message, sessionId, userId }) {
  const guard = checkScope(message)
  if (guard.blocked) {
    yield { type: 'token', text: getBlockedMessage(guard.reason) }
    return
  }

  const session = await loadSession(sessionId, userId)
  const { intent, confidence } = await detectIntent(message, session)

  const [context, memory, knowledgeChunks] = await Promise.all([
    extractContext(message, session.currentContext || {}),
    retrieveMemory(sessionId, userId),
    retrieveKnowledge(message, session.currentContext || {}),
  ])

  const products = await matchProducts(context, { intent, confidence })
  if (products.length) yield { type: 'products', products }

  const { systemPrompt, messages } = assemblePrompt({
    message, intent, context, memory, knowledgeChunks, products,
  })

  let fullText = ''
  for await (const chunk of callLLMStream({ systemPrompt, messages, confidence })) {
    fullText += chunk
    yield { type: 'token', text: chunk }
  }

  const { text: validatedText } = validateResponse(fullText, products)

  Promise.all([
    saveMessage(sessionId, userId, 'user',      message),
    saveMessage(sessionId, userId, 'assistant', validatedText),
    saveSession(sessionId, { ...session, currentContext: { ...session.currentContext, lastQuery: message, lastIntent: intent } }),
  ]).catch(() => {})
  logInteraction({ sessionId, userId, query: message, intent, context, products, response: validatedText })
}

const app  = express()
const PORT = process.env.CHAT_NODE_PORT || process.env.PORT || 3001

app.use(cors())
app.use(express.json({ limit: '10mb' }))

// Serve the chat UI from the same server (one URL: http://localhost:PORT/)
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'chat.html')))
app.use('/admin/intents',       adminIntentsRouter)
app.use('/api/products/upload', productUploadRouter)
app.use('/api/products/embed',  productEmbedRouter)

// ── Chat endpoints (session / message / stream / history / feedback) ──────────
app.use('/chat', chatRouter({
  getDb:        getMongoDb,
  redisClient,
  skipAutoSave: true,
  onMessage:    shoppingMessage,
  onStream:     shoppingStream,
  onFeedback:   ({ sessionId, userId, rating, comment }) =>
    saveFeedback(sessionId, userId, null, rating, comment),
}))

// ── GET /health ───────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const connections = await checkConnections()
  const allOk = Object.values(connections).every((v) => v === 'ok')
  res.status(allOk ? 200 : 503).json({ status: allOk ? 'ok' : 'degraded', connections })
})

// ── POST /products/ingest ─────────────────────────────────────────────────────
// Pass a product schema → scrape via Tavily → extract via OpenAI → store in DB
//
// Body options:
//   { schema: { category, search_queries, attributes_schema, ... } }
//   { schema: {...}, maxProducts: 30, dryRun: true }
app.post('/products/ingest', async (req, res) => {
  const { schema, maxProducts, dryRun = false } = req.body

  if (!schema || !schema.category || !Array.isArray(schema.search_queries)) {
    return res.status(400).json({
      error: 'Body must contain a schema object with category and search_queries[]',
      example: {
        schema: {
          category:        'baby',
          sub_category:    'feeding',
          currency:        'INR',
          max_products:    20,
          default_tags:    ['baby', 'feeding'],
          search_queries:  ['best baby bottle India price'],
          attributes_schema: {
            volume_ml:    'bottle capacity in ml as a number',
            anti_colic:   'anti-colic feature — true or false',
            material:     'bottle material e.g. BPA-free plastic',
          },
        },
      },
    })
  }

  try {
    console.log(`[/products/ingest] category=${schema.category} queries=${schema.search_queries.length} dryRun=${dryRun}`)
    const result = await scrapeBySchema(schema, {
      ...(maxProducts && { maxProducts }),
      dryRun,
    })
    res.json(result)
  } catch (err) {
    console.error('[/products/ingest]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── POST /chat/engagement ─────────────────────────────────────────────────────
app.post('/chat/engagement', async (req, res) => {
  const { sessionId, userId, productId, action } = req.body
  if (!productId || !action) {
    return res.status(400).json({ error: 'productId and action are required' })
  }
  try {
    await logProductEngagement(sessionId, userId, productId, action)
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── Start ─────────────────────────────────────────────────────────────────────
;(async () => {
  await connectRedis().catch((e) => console.warn('[Redis] not connected at startup:', e.message))
  await preloadIntentConfig()
  app.listen(PORT, () => {
    console.log(`Shopping Assistant running on http://localhost:${PORT}`)
    console.log(`  POST /chat/message        — full pipeline`)
    console.log(`  POST /chat/message/stream — streaming SSE`)
    console.log(`  POST /products/ingest          — scrape & store products from schema`)
    console.log(`  GET  /admin/intents            — list intents + pattern hit counts`)
    console.log(`  GET  /admin/intents/patterns   — all patterns`)
    console.log(`  POST /admin/intents/patterns   — add pattern`)
    console.log(`  POST /admin/intents/test       — test a message against patterns`)
    console.log(`  POST /admin/intents/reload     — force DB reload`)
    console.log(`  GET  /health                   — connection status`)
  })
})()

module.exports = app
