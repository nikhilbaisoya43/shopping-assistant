/**
 * Layer 7 — LLM Router
 * Sends the assembled prompt to LM Studio and returns the response.
 * Supports both streaming (SSE) and non-streaming modes.
 *
 * Two tiers:
 *  - fast     (confidence >= 0.85): gpt-4o-mini, shorter timeout
 *  - standard (default):            gpt-4o, full timeout
 */

const { llm, LLM_MODELS } = require('../config/connections')

const TIMEOUTS = {
  fast:     8_000,
  standard: 30_000,
}

const LLM_OFFLINE_MSG =
  "⚠️ The local AI model (Ollama) is currently offline.\n\n" +
  "**To start it:**\n" +
  "```\nbrew services start ollama\n```\n\n" +
  "Models installed: `qwen2.5:1.5b` · `all-minilm`\n\n" +
  "Once Ollama is running on `http://localhost:11434`, I'll be able to respond properly."

function isOfflineError(err) {
  return (
    err.cause?.code === 'ECONNREFUSED' ||
    err.message?.includes('Connection error') ||
    err.message?.includes('ECONNREFUSED') ||
    err.code === 'ECONNREFUSED'
  )
}

/**
 * Call LLM and return full text response (non-streaming)
 * @param {object} params
 * @param {string}  params.systemPrompt
 * @param {Array}   params.messages      - conversation history + current message
 * @param {number}  params.confidence    - from intent detection (picks tier)
 * @returns {{ text: string, usage: object }}
 */
async function callLLM({ systemPrompt, messages, confidence = 0.7 }) {
  const tier  = confidence >= 0.85 ? 'fast' : 'standard'
  const model = LLM_MODELS[tier]

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUTS[tier])

  try {
    const response = await llm.chat.completions.create(
      {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
        ],
        temperature: tier === 'fast' ? 0.3 : 0.7,
        max_tokens:  800,
        stream:      false,
      },
      { signal: controller.signal }
    )

    const text = response.choices[0]?.message?.content?.trim() || ''
    return {
      text,
      usage: response.usage || {},
      tier,
    }
  } catch (err) {
    if (isOfflineError(err)) {
      console.warn('[LLM] Ollama offline — returning offline message')
      return { text: LLM_OFFLINE_MSG, usage: {}, tier, offline: true }
    }
    if (err.name === 'AbortError' || err.message?.includes('abort')) {
      return { text: '⚠️ The AI model took too long to respond. Please try again.', usage: {}, tier }
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Call LLM in streaming mode — yields text chunks via async generator
 * Used by the SSE endpoint in index.js
 *
 * @param {object} params - same as callLLM
 * @yields {string} text chunk
 */
async function* callLLMStream({ systemPrompt, messages, confidence = 0.7 }) {
  const tier  = confidence >= 0.85 ? 'fast' : 'standard'
  const model = LLM_MODELS[tier]

  let stream
  try {
    stream = await llm.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages,
      ],
      temperature: tier === 'fast' ? 0.3 : 0.7,
      max_tokens:  800,
      stream:      true,
    })
  } catch (err) {
    if (isOfflineError(err)) {
      console.warn('[LLM] Ollama offline — yielding offline message')
      yield LLM_OFFLINE_MSG
      return
    }
    throw err
  }

  try {
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content
      if (delta) yield delta
    }
  } catch (err) {
    if (isOfflineError(err)) {
      yield '\n\n' + LLM_OFFLINE_MSG
    } else {
      throw err
    }
  }
}

module.exports = { callLLM, callLLMStream }
