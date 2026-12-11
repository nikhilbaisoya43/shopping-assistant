/**
 * routes/productUpload.js
 *
 * POST /api/products/upload
 *
 * Accepts product data in three formats:
 *   1. JSON body array:      Content-Type: application/json,  body: [{ name, price, ... }, ...]
 *   2. JSON file upload:     multipart/form-data,  field: "file" (.json)
 *   3. CSV file upload:      multipart/form-data,  field: "file" (.csv)
 *
 * Required fields per product:  name, price
 * Optional fields:  description, category, sub_category, brand, sku,
 *                   currency, attributes (JSON), images (array), tags (array),
 *                   in_stock, stock_qty, rating, review_count
 *
 * Upsert strategy: ON CONFLICT (sku) DO UPDATE — safe to re-upload same data.
 * Products without a sku get one auto-generated from name+brand.
 *
 * Response:
 *   { total, inserted, updated, failed, errors: [{ row, reason }] }
 */

const express     = require('express')
const multer      = require('multer')
const { parse }   = require('csv-parse/sync')
const { pgPool }  = require('../config/connections')

const router  = express.Router()
const upload  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

// ─── Field normaliser ─────────────────────────────────────────────────────────

function normalise(raw) {
  const p = {}

  p.name        = (raw.name || raw.Name || raw.title || raw.Title || '').toString().trim()
  p.description = (raw.description || raw.Description || raw.desc || '').toString().trim() || null
  p.category    = (raw.category    || raw.Category    || '').toString().trim().toLowerCase() || null
  p.sub_category= (raw.sub_category|| raw.subCategory || raw.sub_category || '').toString().trim().toLowerCase() || null
  p.brand       = (raw.brand || raw.Brand || '').toString().trim() || null
  p.price       = parseFloat(raw.price || raw.Price || 0)
  p.currency    = (raw.currency || raw.Currency || 'INR').toString().trim().toUpperCase()
  p.in_stock    = raw.in_stock !== undefined ? Boolean(raw.in_stock) : true
  p.stock_qty   = parseInt(raw.stock_qty || raw.stockQty || 0, 10) || 0
  p.rating      = raw.rating  ? parseFloat(raw.rating)  : null
  p.review_count= raw.review_count ? parseInt(raw.review_count, 10) : 0

  // attributes — accept JSONB string or object
  if (raw.attributes && typeof raw.attributes === 'string') {
    try { p.attributes = JSON.parse(raw.attributes) } catch { p.attributes = {} }
  } else {
    p.attributes = (raw.attributes && typeof raw.attributes === 'object') ? raw.attributes : {}
  }

  // images / tags — accept comma-separated strings or arrays
  p.images = toArray(raw.images || raw.image || '')
  p.tags   = toArray(raw.tags   || raw.tag   || '')

  // sku — generate a stable slug from name+brand if not provided
  p.sku = (raw.sku || raw.SKU || raw.Sku || '').toString().trim() || generateSku(p.name, p.brand)

  return p
}

function toArray(val) {
  if (Array.isArray(val)) return val.map(v => v.toString().trim()).filter(Boolean)
  if (typeof val === 'string' && val.trim()) return val.split(',').map(s => s.trim()).filter(Boolean)
  return []
}

function generateSku(name, brand) {
  const base = `${brand || ''}-${name}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
  return base || `product-${Date.now()}`
}

// ─── Validation ───────────────────────────────────────────────────────────────

function validate(p, rowIndex) {
  if (!p.name) return `Row ${rowIndex}: name is required`
  if (isNaN(p.price) || p.price < 0) return `Row ${rowIndex}: price must be a non-negative number`
  return null
}

// ─── Bulk upsert ──────────────────────────────────────────────────────────────

async function upsertProduct(p) {
  const { rows } = await pgPool.query(
    `INSERT INTO products
       (name, description, category, sub_category, brand, sku, price, currency,
        attributes, images, tags, in_stock, stock_qty, rating, review_count, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, NOW())
     ON CONFLICT (sku) DO UPDATE SET
       name         = EXCLUDED.name,
       description  = EXCLUDED.description,
       category     = EXCLUDED.category,
       sub_category = EXCLUDED.sub_category,
       brand        = EXCLUDED.brand,
       price        = EXCLUDED.price,
       currency     = EXCLUDED.currency,
       attributes   = EXCLUDED.attributes,
       images       = EXCLUDED.images,
       tags         = EXCLUDED.tags,
       in_stock     = EXCLUDED.in_stock,
       stock_qty    = EXCLUDED.stock_qty,
       rating       = EXCLUDED.rating,
       review_count = EXCLUDED.review_count,
       updated_at   = NOW()
     RETURNING (xmax = 0) AS is_insert`,
    [
      p.name, p.description, p.category, p.sub_category, p.brand,
      p.sku, p.price, p.currency,
      JSON.stringify(p.attributes), p.images, p.tags,
      p.in_stock, p.stock_qty, p.rating, p.review_count,
    ]
  )
  return rows[0].is_insert ? 'inserted' : 'updated'
}

// ─── Parse incoming data ──────────────────────────────────────────────────────

function parseBody(req, file) {
  if (file) {
    const ext = file.originalname.split('.').pop().toLowerCase()
    if (ext === 'csv') {
      return parse(file.buffer, { columns: true, skip_empty_lines: true, trim: true })
    }
    if (ext === 'json') {
      const parsed = JSON.parse(file.buffer.toString('utf8'))
      return Array.isArray(parsed) ? parsed : [parsed]
    }
    throw new Error(`Unsupported file type: .${ext}. Use .json or .csv`)
  }
  if (Array.isArray(req.body)) return req.body
  if (req.body && Array.isArray(req.body.products)) return req.body.products
  throw new Error('Body must be a JSON array, or a file upload (.json / .csv)')
}

// ─── Route ────────────────────────────────────────────────────────────────────

router.post('/', upload.single('file'), async (req, res) => {
  const companyName   = (req.body.company_name   || '').toString().trim() || null
  const contactPerson = (req.body.contact_person || '').toString().trim() || null
  const uploadNotes   = (req.body.notes          || '').toString().trim() || null

  let rows
  try {
    rows = parseBody(req, req.file)
  } catch (err) {
    return res.status(400).json({ error: err.message })
  }

  if (!rows.length) return res.status(400).json({ error: 'No products found in the upload' })

  const result  = { total: rows.length, inserted: 0, updated: 0, failed: 0, errors: [], company_name: companyName }
  const BATCH   = 50

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH)
    await Promise.all(batch.map(async (raw, j) => {
      const rowIndex = i + j + 1
      try {
        const product = normalise(raw)
        if (companyName)   product.attributes.source_company = companyName
        if (contactPerson) product.attributes.contact_person = contactPerson
        if (uploadNotes)   product.attributes.upload_notes   = uploadNotes
        const err = validate(product, rowIndex)
        if (err) {
          result.failed++
          result.errors.push({ row: rowIndex, reason: err })
          return
        }
        const outcome = await upsertProduct(product)
        result[outcome]++
      } catch (err) {
        result.failed++
        result.errors.push({ row: rowIndex, reason: err.message })
      }
    }))
  }

  const status = result.failed === result.total ? 400 : 200
  res.status(status).json(result)
})

module.exports = router
