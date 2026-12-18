/**
 * tests/fakeLlm.js — deterministic fake OpenAI-compatible server (no real model).
 *   POST /v1/chat/completions  (stream + non-stream)
 *   POST /v1/embeddings        (384-dim, hash based)
 * Usage: node tests/fakeLlm.js [port]   or   require('./fakeLlm').start(port)
 */
const http = require('http')
const crypto = require('crypto')

function embed(text) {
  const v = new Array(384).fill(0)
  for (const w of String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const h = crypto.createHash('md5').update(w).digest()
    for (let i = 0; i < 6; i++) v[(h[i * 2] << 8 | h[i * 2 + 1]) % 384] += 1
  }
  const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1
  return v.map((x) => x / n)
}

function reply(body) {
  const msgs = body.messages || []
  const last = String(msgs[msgs.length - 1]?.content || '')
  if (/^User message:/.test(last)) return '{"intent":"product_search","confidence":0.9,"sub_intent":null}'
  if (/^Message:/.test(last)) return '{}'
  return 'FAKE-LLM: here are some options that match what you asked for.'
}

function start(port = 11499) {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch {}
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (req.url.endsWith('/embeddings')) {
        const inputs = Array.isArray(body.input) ? body.input : [body.input]
        return send(200, { object: 'list', model: body.model, data: inputs.map((t, index) => ({ object: 'embedding', index, embedding: body.encoding_format === 'base64' ? Buffer.from(new Float32Array(embed(t)).buffer).toString('base64') : embed(t) })), usage: { prompt_tokens: 1, total_tokens: 1 } })
      }
      if (req.url.endsWith('/chat/completions')) {
        const text = reply(body)
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const base = { id: 'fake', object: 'chat.completion.chunk', model: body.model }
          for (const w of text.split(/(?<= )/)) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
          return res.end()
        }
        return send(200, { id: 'fake', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      }
      send(404, { error: 'not found' })
    })
  })
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)))
}

module.exports = { start, embed }
if (require.main === module) start(parseInt(process.argv[2]) || 11499).then(() => console.log('fake LLM on', process.argv[2] || 11499))
