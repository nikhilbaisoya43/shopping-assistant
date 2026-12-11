/**
 * Layer 6 — Prompt Assembly
 * Combines everything collected so far into the final prompt
 * that gets sent to the LLM.
 *
 * Order of injection (token-efficient):
 *  1. System role + persona
 *  2. User memory summary
 *  3. Knowledge chunks (RAG)
 *  4. Product list
 *  5. Conversation history (short-term)
 *  6. Current user message
 */


const SYSTEM_PERSONA = `You are a friendly and knowledgeable shopping assistant.
Your job is to help users find products from the catalog provided to you.

Rules:
- ONLY recommend products that appear in the ## Available Products section below.
- If the ## Available Products section says "No products found", you MUST say you do not have that item in your catalog right now. Do NOT suggest or invent any brand names, product names, or alternatives that are not in the list.
- Never make up product names, prices, brands, or specifications.
- Keep responses concise (2–4 sentences max) unless the user asks for details.
- Always mention price and why a product fits the user's needs.
- If the user has a specific problem (e.g., colic baby), address that directly.`

/**
 * Assemble the full prompt for the LLM
 * @param {object} params
 * @param {string}   params.message        - current user message
 * @param {string}   params.intent         - detected intent
 * @param {object}   params.context        - extracted context
 * @param {object}   params.memory         - { messages, userProfile, summary }
 * @param {Array}    params.knowledgeChunks - from RAG layer
 * @param {Array}    params.products        - from product matcher
 * @returns {{ systemPrompt: string, messages: Array }}
 */
function assemblePrompt({ message, intent, context, memory, knowledgeChunks, products }) {
  const systemPrompt = buildSystemPrompt(intent, context, memory, knowledgeChunks, products)
  const messages = buildMessageList(memory.messages || [], message)

  return { systemPrompt, messages }
}

/**
 * Build the system prompt with all context blocks
 */
function buildSystemPrompt(intent, context, memory, knowledgeChunks, products) {
  const parts = [SYSTEM_PERSONA]

  // User memory block
  if (memory.summary) {
    parts.push(`\n## User Context\n${memory.summary}`)
  }

  // Context block (extracted entities)
  const contextStr = buildContextBlock(context)
  if (contextStr) {
    parts.push(`\n## What the user is looking for\n${contextStr}`)
  }

  // Knowledge / RAG block
  if (knowledgeChunks.length > 0) {
    const chunks = knowledgeChunks
      .slice(0, 3)
      .map((k, i) => `[${i + 1}] ${k.content}`)
      .join('\n\n')
    parts.push(`\n## Relevant Knowledge\n${chunks}`)
  }

  // Product list block
  if (products.length > 0) {
    const productBlock = buildProductBlock(products)
    parts.push(`\n## Available Products\n${productBlock}`)
  } else {
    parts.push('\n## Available Products\nNo products found matching the criteria.')
  }

  // Intent-specific instruction
  const intentInstruction = getIntentInstruction(intent, context)
  if (intentInstruction) {
    parts.push(`\n## Task\n${intentInstruction}`)
  }

  return parts.join('\n')
}

/**
 * Format extracted context as readable text
 */
function buildContextBlock(context) {
  const lines = []
  if (context.category)    lines.push(`Category: ${context.category}`)
  if (context.brand)       lines.push(`Brand preference: ${context.brand}`)
  if (context.budget)      lines.push(`Budget: ${context.budget}`)
  if (context.price_max)   lines.push(`Max price: ${context.price_max}`)
  if (context.price_min)   lines.push(`Min price: ${context.price_min}`)
  if (context.age_group)   lines.push(`Age group: ${context.age_group}`)
  if (context.issue)       lines.push(`Problem to solve: ${context.issue}`)
  if (context.color)       lines.push(`Color: ${context.color}`)
  if (context.size)        lines.push(`Size: ${context.size}`)
  if (context.attributes?.length) lines.push(`Required features: ${context.attributes.join(', ')}`)
  return lines.join('\n')
}

/**
 * Format product list for LLM prompt
 */
function buildProductBlock(products) {
  return products.map((p, i) => {
    const price = `${p.currency} ${p.price.toLocaleString('en-IN')}`
    const rating = p.rating ? ` | ⭐ ${p.rating}/5 (${p.reviews} reviews)` : ''
    const brand  = p.brand ? ` by ${p.brand}` : ''
    const desc   = p.description ? `\n   ${p.description.slice(0, 150)}` : ''
    return `${i + 1}. [ID:${p.id}] ${p.name}${brand} — ${price}${rating}${desc}`
  }).join('\n\n')
}

/**
 * Intent-specific final instruction injected at the end of the system prompt
 */
function getIntentInstruction(intent, context) {
  switch (intent) {
    case 'product_recommendation':
      return 'Recommend the top 2–3 products from the list that best fit the user\'s needs. Explain why each one is a good fit.'

    case 'comparison':
      return 'Compare the products from the list. Use a short bullet-point format highlighting differences in price, features, and use case.'

    case 'price_inquiry':
      return 'Answer the price question directly. Mention the cheapest and best-value option if multiple products are available.'

    case 'product_info':
      return 'Provide detailed information about the specific product the user asked about. Include key features and specifications.'

    case 'product_search':
      return 'Present the matching products clearly. Include name, price, and a one-line reason why it fits.'

    case 'cart_action':
      return 'Confirm the cart action and suggest complementary products if relevant.'

    case 'general_chat':
      return 'Respond conversationally and guide the user toward finding a product you can help with.'

    default:
      return null
  }
}

/**
 * Build the messages array (conversation history + current message)
 */
function buildMessageList(history, currentMessage) {
  const messages = history.map((m) => ({
    role:    m.role,
    content: m.content,
  }))

  messages.push({ role: 'user', content: currentMessage })
  return messages
}

module.exports = { assemblePrompt }
