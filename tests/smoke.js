/**
 * tests/smoke.js — offline end-to-end smoke test against a FAKE LLM.
 * Uses separate DBs (shopping_db_test, shopping_vectors_test, mongo shopping_chat_test, redis db 15).
 * Requires local postgres + redis + mongodb running (dev.sh test ensures that).
 */
const { spawn, spawnSync } = require('child_process')
const path = require('path')
const fs = require('fs')
const fake = require('./fakeLlm')

const ROOT = path.join(__dirname, '..')
const PORT = 3911, LLM_PORT = 11911
const USER = process.env.USER || 'postgres'
const BASE = `http://127.0.0.1:${PORT}`
const env = {
  ...process.env,
  CHAT_NODE_PORT: String(PORT),
  DB_USER: USER, DB_PASSWORD: '', DB_HOST: '127.0.0.1', DB_PORT: '5432',
  SHOPPING_DB: 'shopping_db_test',
  SHOPPING_VECTOR_URL: `postgresql://${USER}@127.0.0.1:5432/shopping_vectors_test`,
  MONGODB: 'mongodb://127.0.0.1:27017', SHOPPING_MONGO_DB: 'shopping_chat_test',
  REDIS_URL: 'redis://127.0.0.1:6379', SHOPPING_REDIS_DB: '15',
  OLLAMA_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
}

let failed = 0
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!cond) failed++ }
const j = async (url, opts) => { const r = await fetch(BASE + url, opts); const t = await r.text(); let b; try { b = JSON.parse(t) } catch { b = t } return { status: r.status, body: b } }

async function sse(url, body) {
  const r = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const txt = await r.text()
  return txt.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => { try { return JSON.parse(l.slice(6)) } catch { return { raw: l } } })
}

;(async () => {
  const stub = await fake.start(LLM_PORT)
  let server
  const killAll = () => { try { server && server.kill('SIGKILL') } catch {} ; try { stub.close() } catch {} }
  const hard = setTimeout(() => { console.error('FAIL  global timeout 150s'); killAll(); process.exit(2) }, 150000)
  try {
    const s = spawnSync('node', ['scripts/setup.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 })
    check('setup.js (test DBs)', s.status === 0, s.status === 0 ? '' : (s.stdout + s.stderr).slice(-600))
    if (s.status !== 0) throw new Error('setup failed')

    server = spawn('node', ['index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''; server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d))
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/health'); break } catch { await new Promise((r) => setTimeout(r, 250)) } }

    const h = await j('/health')
    check('GET /health ok', h.status === 200 && h.body.status === 'ok', JSON.stringify(h.body))

    const page = await fetch(BASE + '/').then((r) => r.text())
    check('GET / serves chat.html', /<html|<!DOCTYPE/i.test(page) && page.includes('location.origin'))

    const sess = await j('/chat/session')
    const sessionId = sess.body.sessionId
    check('session create', sess.status === 200 && !!sessionId, sessionId)

    const csv = fs.readFileSync(path.join(ROOT, 'samples/products.csv'))
    const form = new FormData(); form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv')
    const up = await j('/api/products/upload', { method: 'POST', body: form })
    check('upload sample products', up.status === 200 && up.body.total === 10 && up.body.failed === 0, JSON.stringify(up.body).slice(0, 200))

    const emb = await j('/api/products/embed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('embed products', emb.status === 200 && emb.body.embedded >= 10 && emb.body.failed === 0, JSON.stringify(emb.body).slice(0, 200))

    const ev = await sse('/chat/message/stream', { message: 'show me a wireless mouse under 2000', sessionId })
    const tokens = ev.filter((e) => e.type === 'token')
    const done = ev.find((e) => e.type === 'done')
    const prods = ev.find((e) => e.type === 'products')
    check('stream: tokens', tokens.length > 0, tokens.map((t) => t.text).join('').slice(0, 60))
    check('stream: done event', !!done, JSON.stringify(ev.slice(-1)[0]).slice(0, 100))
    check('stream: product cards', !!prods && prods.products.length > 0, prods ? prods.products.map((p) => p.name).join(' | ') : JSON.stringify(ev).slice(0, 300))

    await new Promise((r) => setTimeout(r, 1500)) // history is saved async after the stream
    const hist = await j(`/chat/history?sessionId=${sessionId}`)
    check('history has messages', hist.status === 200 && hist.body.messages && hist.body.messages.length >= 2, `n=${hist.body.messages?.length}`)

    const fb = await j('/chat/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, userId: 'smoke', rating: 'up', comment: 'ok' }) })
    check('feedback 200', fb.status === 200, JSON.stringify(fb.body).slice(0, 100))
    if (failed) console.log('--- server log tail ---\n' + log.slice(-1500))
  } catch (e) {
    check('no exception', false, e.message)
  } finally {
    clearTimeout(hard); killAll()
  }
  console.log(failed ? `\nSMOKE FAILED (${failed})` : '\nSMOKE PASSED')
  process.exit(failed ? 1 : 0)
})()
