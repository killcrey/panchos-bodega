// Sale pricing, shared by the storefront (main.js, cart.js). The checkout edge
// function (supabase/functions/create-checkout-session) re-implements the same
// rule in Deno — it is the one that actually decides what gets charged, so keep
// the two in step.
//
// A product is "on sale" when it has a sale_price_cents below its normal
// price_cents AND now falls inside [sale_starts_at, sale_ends_at] (either end
// may be blank = open-ended). Only plain priced products qualify: Offer Based
// (the buyer names the price), Free, $0 and Services never do.

// The banner's name for the sale changes with the date: "Early Black Friday
// Savings" until the end of Thursday Nov 26, Black Friday from Fri Nov 27
// 00:00 Pacific, Cyber Monday from Mon Nov 30 00:00 Pacific. (Which products
// are marked down, and when, is still decided per product, below.)
export const BLACK_FRIDAY_STARTS = Date.parse('2026-11-27T00:00:00-08:00')
export const CYBER_MONDAY_STARTS = Date.parse('2026-11-30T00:00:00-08:00')
export function saleLabel(now = Date.now()) {
  if (now >= CYBER_MONDAY_STARTS) return 'Cyber Monday Sale'
  if (now >= BLACK_FRIDAY_STARTS) return 'Black Friday Sale'
  return 'Early Black Friday Savings'
}
// Last moment the current label applies (for the "through ..." text): the next
// label change, or the sale's own end if that comes first.
export function labelEndsAt(saleEndsMs, now = Date.now()) {
  const next = [BLACK_FRIDAY_STARTS, CYBER_MONDAY_STARTS].find((t) => t > now)
  if (next != null && (saleEndsMs == null || saleEndsMs > next)) return next
  return saleEndsMs
}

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
