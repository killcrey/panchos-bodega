// Sale pricing, shared by the storefront (main.js, cart.js). The checkout edge
// function (supabase/functions/create-checkout-session) re-implements the same
// rule in Deno — it is the one that actually decides what gets charged, so keep
// the two in step.
//
// A product is "on sale" when it has a sale_price_cents below its normal
// price_cents AND now falls inside [sale_starts_at, sale_ends_at] (either end
// may be blank = open-ended). Only plain priced products qualify: Offer Based
// (the buyer names the price), Free, $0 and Services never do.

export const SALE_LABEL = 'Black Friday Sale'

export function activeSale(product, now = Date.now()) {
  if (!product) return null
  const sale = product.sale_price_cents
  const regular = product.price_cents
  if (!Number.isInteger(sale) || sale <= 0) return null
  if (!Number.isInteger(regular) || sale >= regular) return null
  if ((product.pricing_mode || 'standard') !== 'standard') return null
  if (product.category === 'services') return null
  const starts = product.sale_starts_at ? Date.parse(product.sale_starts_at) : null
  const ends = product.sale_ends_at ? Date.parse(product.sale_ends_at) : null
  if (starts != null && !Number.isNaN(starts) && now < starts) return null
  if (ends != null && !Number.isNaN(ends) && now >= ends) return null
  return {
    salePriceCents: sale,
    regularCents: regular,
    percentOff: Math.round((1 - sale / regular) * 100),
    endsAt: ends != null && !Number.isNaN(ends) ? ends : null,
  }
}

// The base price (before any size surcharge) a buyer pays right now.
export function basePriceCents(product, now = Date.now()) {
  const s = activeSale(product, now)
  return s ? s.salePriceCents : product.price_cents
}

export const formatUsd = (cents) => `$${(cents / 100).toFixed(2)}`

// "Mon, Nov 30" in the store's home time zone, whatever the viewer's is.
export function formatSaleEnd(ms) {
  return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' })
}
