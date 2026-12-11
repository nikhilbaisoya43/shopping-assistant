#!/usr/bin/env node
/**
 * products/ingest.js — CLI runner for the product scraper
 *
 * Usage:
 *   node products/ingest.js --schema baby_products
 *   node products/ingest.js --schema electronics --max 30
 *   node products/ingest.js --schema clothing --dry-run
 *   node products/ingest.js --file ./my_custom_schema.json
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env.local') })

const path = require('path')
const fs   = require('fs')
const { scrapeBySchema } = require('./scraper')

const SCHEMAS_DIR = path.join(__dirname, 'schemas')

function parseArgs() {
  const args = process.argv.slice(2)
  const opts = { schemaName: null, filePath: null, maxProducts: null, dryRun: false }

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--schema' && args[i + 1]) opts.schemaName = args[++i]
    if (args[i] === '--file'   && args[i + 1]) opts.filePath   = args[++i]
    if (args[i] === '--max'    && args[i + 1]) opts.maxProducts = parseInt(args[++i])
    if (args[i] === '--dry-run') opts.dryRun = true
  }
  return opts
}

function loadSchema(opts) {
  let filePath
  if (opts.filePath) {
    filePath = path.resolve(opts.filePath)
  } else if (opts.schemaName) {
    filePath = path.join(SCHEMAS_DIR, `${opts.schemaName}.json`)
  } else {
    console.error('Usage: node products/ingest.js --schema <name>  OR  --file <path>')
    console.error('\nAvailable schemas:')
    fs.readdirSync(SCHEMAS_DIR)
      .filter(f => f.endsWith('.json'))
      .forEach(f => console.error(`  ${f.replace('.json', '')}`))
    process.exit(1)
  }

  if (!fs.existsSync(filePath)) {
    console.error(`Schema file not found: ${filePath}`)
    process.exit(1)
  }

  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

async function main() {
  const opts   = parseArgs()
  const schema = loadSchema(opts)

  const options = {
    dryRun: opts.dryRun,
    ...(opts.maxProducts && { maxProducts: opts.maxProducts }),
  }

  console.log(`\n━━━ Product Ingest ━━━`)
  console.log(`Category   : ${schema.category}`)
  console.log(`Queries    : ${schema.search_queries.length}`)
  console.log(`Max items  : ${options.maxProducts || schema.max_products || 20}`)
  console.log(`Dry run    : ${options.dryRun}`)
  console.log(``)

  const start = Date.now()
  try {
    const result = await scrapeBySchema(schema, options)
    const secs   = ((Date.now() - start) / 1000).toFixed(1)

    console.log(`\n━━━ Result ━━━`)
    console.log(`Total found : ${result.total}`)
    if (!result.dryRun) {
      console.log(`Inserted    : ${result.inserted}`)
      console.log(`Updated     : ${result.updated}`)
      console.log(`Errors      : ${result.errors}`)
    }
    console.log(`Time        : ${secs}s`)

    if (result.dryRun && result.products?.length) {
      console.log('\nSample products (dry-run preview):')
      result.products.slice(0, 3).forEach(p => {
        console.log(`  • ${p.name} — ₹${p.price} (${p.brand || 'unknown brand'})`)
      })
    }
  } catch (err) {
    console.error(`\n[ERROR] ${err.message}`)
    process.exit(1)
  }

  process.exit(0)
}

main()
