/**
 * Layer 9 — Response Formatting
 * Packages the validated LLM text + matched products into the
 * final API response shape that the frontend consumes.
 *
 * Response shape:
 * {
 *   message: string,           — main text to display
 *   products: ProductCard[],   — product cards to render
 *   options: ActionButton[],   — suggested action buttons
 *   meta: { intent, sessionId, ... }
 * }
 */


/**
 * Format the validated response into the final API shape
 * @param {object} params
 * @param {string}  params.text       - validated LLM response text
 * @param {Array}   params.products   - matched products from productMatcher
 * @param {string}  params.intent     - detected intent
 * @param {object}  params.context    - extracted context
 * @param {string}  params.sessionId
 * @returns {object} formatted response
 */
function formatResponse({ text, products, intent, context, sessionId }) {
  const productCards = buildProductCards(products)
  const options      = buildActionButtons(intent, products, context)

  return {
    message:  text,
    products: productCards,
    options,
    meta: {
      intent,
      sessionId,
      productCount: productCards.length,
      timestamp: new Date().toISOString(),
    },
  }
}

/**
 * Convert raw product objects to display-ready cards
 */
function buildProductCards(products) {
  if (!products || products.length === 0) return []

  return products.map((p) => ({
    id:          p.id,
    name:        p.name,
    brand:       p.brand    || null,
    price:       formatPrice(p.price, p.currency),
    priceRaw:    p.price,
    image:       p.image    || null,
    rating:      p.rating   || null,
    reviews:     p.reviews  || 0,
    description: p.description
      ? p.description.slice(0, 200)
      : null,
    in_stock:    p.in_stock,
    badge:       getBadge(p),
  }))
}

/**
 * Format price with currency symbol
 */
function formatPrice(price, currency = 'INR') {
  if (!price && price !== 0) return null
  const symbols = { INR: '₹', USD: '$', EUR: '€', GBP: '£' }
  const symbol = symbols[currency] || currency
  return `${symbol}${Number(price).toLocaleString('en-IN')}`
}

/**
 * Assign a badge to the product based on signals
 */
function getBadge(product) {
  if (!product.rating) return null
  if (product.rating >= 4.5 && product.reviews >= 100) return 'Top Rated'
  if (product.reviews >= 500) return 'Best Seller'
  if (product.rating >= 4.0) return 'Highly Rated'
  return null
}

/**
 * Build contextual action buttons based on intent
 */
function buildActionButtons(intent, products, context) {
  const buttons = []

  if (products.length > 0) {
    buttons.push({
      key:   'compare',
      label: 'Compare These',
      type:  'button',
      style: 'secondary',
    })

    buttons.push({
      key:   'add_to_cart',
      label: 'Add to Cart',
      type:  'button',
      style: 'primary',
      config: { productId: products[0]?.id },
    })
  }

  if (intent === 'product_recommendation' || intent === 'product_search') {
    buttons.push({
      key:   'show_more',
      label: 'Show More Options',
      type:  'button',
      style: 'secondary',
    })
  }

  if (context.budget === 'low') {
    buttons.push({
      key:   'budget_filter',
      label: 'Under ₹1,000',
      type:  'button',
      style: 'secondary',
      config: { price_max: 1000 },
    })
  }

  buttons.push({
    key:         'refine',
    label:       'Refine Search',
    type:        'text_input',
    placeholder: 'Tell me more about what you need...',
  })

  return buttons
}

module.exports = { formatResponse }
