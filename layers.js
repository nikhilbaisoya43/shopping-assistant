/**
 * layers.js — Main Pipeline Orchestrator
 *
 * Runs all 10 layers in sequence for every user message.
 * Routing is driven by `pipeline_handler` returned from L1 intent detection —
 * no hardcoded intent strings; new intents auto-route once created in the DB.
 *
 *  L0  Scope Guard          — block injections / off-topic
 *  L1  Intent Detection     — classify what the user wants + assign pipeline_handler
 *  L2  Context Extraction   — pull entities (category, budget, brand…)
 *  L3  Memory Retrieval     — load conversation history + user profile
 *  L4  Knowledge Retrieval  — RAG search from pgvector
 *  L5  Product Matching     — filter + rank from PostgreSQL
 *  L6  Prompt Assembly      — combine everything into LLM prompt
 *  L7  LLM Router           — call Ollama, get response
 *  L8  Response Validation  — guardrails, hallucination check
 *  L9  Response Formatting  — shape into { message, products, options }
 *  L10 Feedback Loop        — async log (fire-and-forget)
 *
 * pipeline_handler controls which layers run:
 *   chat    — L1 only → simple greeting response (no DB, no LLM product call)
 *   product — full L1–L10 pipeline
 *   cart    — L1–L3 + L6–L10 (context + memory + LLM, no product search)
 *   order   — L1–L3 + L6–L10 (context + memory + LLM, no product search)
 *   support — L1–L3 + L6–L10 (context + memory + LLM, no product search)
 */

const { checkScope, getBlockedMessage }  = require('./core/scopeGuard')
const { loadSession, saveSession }        = require('./core/sessionManager')
const { detectIntent }                    = require('./core/intentDetection')
const { extractContext }                  = require('./core/contextExtraction')
const { retrieveMemory, saveMessage }     = require('./core/memoryRetrieval')
const { retrieveKnowledge }               = require('./core/knowledgeRetrieval')
const { matchProducts }                   = require('./core/productMatcher')
const { assemblePrompt }                  = require('./core/promptAssembly')
const { callLLM }                         = require('./core/llmRouter')
const { validateResponse }                = require('./core/responseValidator')
const { formatResponse }                  = require('./core/responseFormatter')
const { logInteraction }                  = require('./core/feedbackLoop')

// Controls which heavy layers each handler runs
const HANDLER_CONFIG = {
  chat:    { runProducts: false, runKnowledge: false, skipToChat: true  },
  product: { runProducts: true,  runKnowledge: true,  skipToChat: false },
  cart:    { runProducts: false, runKnowledge: false, skipToChat: false },
  order:   { runProducts: false, runKnowledge: false, skipToChat: false },
  support: { runProducts: false, runKnowledge: false, skipToChat: false },
}

/**
 * Handle a single user message through the full pipeline
 *
 * @param {object} params
 * @param {string}  params.message   - raw user text
 * @param {string}  params.sessionId
 * @param {string}  params.userId
 * @returns {object} { message, products, options, meta }
 */
async function handleMessage({ message, sessionId, userId }) {
  // ── L0: Scope Guard ──────────────────────────────────────────────────────────
  const guard = checkScope(message)
  if (guard.blocked) {
    return buildBlockedResponse(guard.reason, sessionId)
  }

  // ── Load session (working memory) ────────────────────────────────────────────
  const session = await loadSession(sessionId, userId)

  // ── L1: Intent Detection ─────────────────────────────────────────────────────
  const { intent, confidence, pipeline_handler: handler = 'product' } =
    await detectIntent(message, session)

  const config = HANDLER_CONFIG[handler] || HANDLER_CONFIG.product

  // Short-circuit: chat intents get an immediate greeting response
  if (config.skipToChat) {
    return buildChatResponse(message, sessionId, intent)
  }

  // Run L2 + L3 in parallel (always needed for non-chat handlers)
  const [context, memory] = await Promise.all([
    // ── L2: Context Extraction ──────────────────────────────────────────────────
    extractContext(message, session.currentContext || {}),
    // ── L3: Memory Retrieval ────────────────────────────────────────────────────
    retrieveMemory(sessionId, userId),
  ])

  // ── L4: Knowledge Retrieval (RAG) — product handler only ─────────────────────
  const knowledgeChunks = config.runKnowledge
    ? await retrieveKnowledge(message, session.currentContext || {})
    : []

  // ── L5: Product Matching — product handler only ───────────────────────────────
  const products = config.runProducts
    ? await matchProducts(context, { intent, confidence })
    : []

  // ── L6: Prompt Assembly ──────────────────────────────────────────────────────
  const { systemPrompt, messages: promptMessages } = assemblePrompt({
    message,
    intent,
    context,
    memory,
    knowledgeChunks,
    products,
  })

  // ── L7: LLM Router ───────────────────────────────────────────────────────────
  const { text: rawText, usage, tier } = await callLLM({
    systemPrompt,
    messages: promptMessages,
    confidence,
  })

  // ── L8: Response Validation ──────────────────────────────────────────────────
  const { text: validatedText } = validateResponse(rawText, products)

  // ── L9: Response Formatting ──────────────────────────────────────────────────
  const formatted = formatResponse({
    text:      validatedText,
    products,
    intent,
    context,
    sessionId,
  })

  // ── Persist: save message pair + update session ───────────────────────────────
  await Promise.all([
    saveMessage(sessionId, userId, 'user',      message),
    saveMessage(sessionId, userId, 'assistant', validatedText),
    saveSession(sessionId, {
      ...session,
      currentContext: {
        ...session.currentContext,
        ...context,
        lastQuery:    message,
        lastIntent:   intent,
        lastProducts: products.map((p) => p.id),
      },
    }),
  ])

  // ── L10: Feedback Loop (async, non-blocking) ─────────────────────────────────
  logInteraction({
    sessionId, userId, query: message,
    intent, context, products,
    response: validatedText, usage, tier,
  })

  return formatted
}

/**
 * Blocked response — scope guard fired
 */
function buildBlockedResponse(reason, sessionId) {
  return {
    message:  getBlockedMessage(reason),
    products: [],
    options: [
      { key: 'search', label: 'Search for a product', type: 'text_input', placeholder: "What are you looking for?" },
    ],
    meta: { intent: 'blocked', sessionId, timestamp: new Date().toISOString() },
  }
}

/**
 * Chat response — no product lookup needed (handler: chat)
 */
function buildChatResponse(_message, sessionId, intent) {
  const greetings = [
    "Hi there! I'm your shopping assistant. What are you looking for today?",
    "Hello! I can help you find the perfect product. What do you need?",
    "Hey! Ready to help you shop. What are you searching for?",
  ]
  const text = greetings[Math.floor(Math.random() * greetings.length)]

  return {
    message: text,
    products: [],
    options: [
      { key: 'browse', label: 'Browse Categories', type: 'button', style: 'primary' },
      { key: 'search', label: 'Search Products',   type: 'text_input', placeholder: "e.g. best laptop under ₹50,000" },
    ],
    meta: { intent, sessionId, timestamp: new Date().toISOString() },
  }
}

module.exports = { handleMessage }
