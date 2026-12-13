import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import Stripe from "https://esm.sh/stripe@11.1.0?target=deno"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const SITE_URL = 'https://bodega.theinvisiblepanchos.com'

// Audit finding (AUDIT.md Pass 3): no external call in this function had a
// timeout, so a hung Shippo/Printful rate-quote request could block
// checkout indefinitely instead of failing cleanly.
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// True when a Shippo shipment was quoted for this parcel weight and address.
function quoteMatches(shipment: any, toAddress: any, weightOz: number): boolean {
  const parcel = shipment?.parcels?.[0]
  const to = shipment?.address_to
  if (!parcel || !to) return false
  const plain = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const zip = (v: unknown) => plain(v).slice(0, 5)
  return parcel.mass_unit === 'oz' && Math.abs(Number(parcel.weight) - weightOz) < 0.01
    && zip(to.zip) === zip(toAddress?.zip)
    && plain(to.country) === plain(toAddress?.country)
    && plain(to.street1) === plain(toAddress?.street1)
}

// CDs / cassettes (products.disc_ids) are quoted live from the manufacturer.
// The customer only ever sees the carrier's service name. Mirrored in
// get-shipping-rates and create-checkout-session; keep the two in step.
async function fetchDiscRates(toAddress: any, qtyById: Record<string, number>) {
  const unavailable = 'Shipping for CDs and cassettes is not available for that address right now.'
  const country = String(toAddress?.country || '').toUpperCase()
  if (country !== 'US' && country !== 'CA') throw new Error('CDs and cassettes ship to the US and Canada only.')
  const params = new URLSearchParams({
    RequestType: 'ShippingOptions', Country: country === 'CA' ? 'Canada' : 'United States',
    State_Province: String(toAddress.state), PostalCode: country === 'CA' ? String(toAddress.zip).trim() : String(toAddress.zip).trim().slice(0, 5),
  })
  for (const [id, qty] of Object.entries(qtyById)) { params.append('ProductId', id); params.append('Quantity', String(qty)) }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  let body = ''
  try {
    body = await (await fetch(`https://Kunaki.com/HTTPService.ASP?${params}`, { signal: controller.signal })).text()
  } catch (err) {
    // A raw fetch error names the URL, and this message reaches the shopper.
    console.error('CD / cassette shipping quote failed', err)
    throw new Error(unavailable)
  } finally {
    clearTimeout(timer)
  }
  const rates = [...body.matchAll(/<Option>\s*<Description>([^<]*)<\/Description>\s*<DeliveryTime>([^<]*)<\/DeliveryTime>\s*<Price>([^<]*)<\/Price>/gi)]
    .map((m) => ({
      service: m[1].trim(),
      estimatedDays: Math.max(0, ...(m[2].match(/\d+/g) || []).map(Number)) || null,
      amount: parseFloat(m[3]),
    }))
    .filter((r) => r.service && r.amount > 0)
    .sort((a, b) => a.amount - b.amount)
  if (!/<ErrorCode>\s*0\s*<\/ErrorCode>/i.test(body) || rates.length === 0) {
    console.error('CD shipping quote failed:', body.slice(0, 300))
    throw new Error(unavailable)
  }
  return rates
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const { items, rateId, toAddress } = await req.json()

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Your cart is empty.')
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const productIds = [...new Set(items.map((i: any) => i.productId))]
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, title, price_cents, category, stripe_product_id, published, inventory_count, weight_oz, sizes, printful_variant_map, pricing_mode, offer_min_cents, offer_max_cents, sale_price_cents, sale_starts_at, sale_ends_at, disc_ids')
      .in('id', productIds)

    if (productsError) throw productsError
    const productsById = new Map((products || []).map(p => [p.id, p]))

    const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') as string, {
      apiVersion: '2022-11-15',
      httpClient: Stripe.createFetchHttpClient(),
      timeout: 15000,
    })

    // California (and most states) don't tax digital goods delivered purely
    // electronically, only tangible property — but Stripe Tax treats every
    // product as general tangible goods (txcd_99999999) unless it's told
    // otherwise. A product ships (and stays taxed as tangible goods) if it
    // has a package weight set; otherwise it's a pure digital download and
    // gets tagged with the closest matching digital-goods tax code so Stripe
    // Tax stops charging sales tax on it. Verified against the live Stripe
    // Tax Codes API.
    const DIGITAL_TAX_CODE_BY_CATEGORY: Record<string, string> = {
      music: 'txcd_10401100', // Digital Audio Works — downloaded, permanent rights
      art: 'txcd_10505001',   // Digital Finished Artwork — downloaded, permanent rights
    }
    const DEFAULT_DIGITAL_TAX_CODE = 'txcd_10503000' // Digital other news/documents — downloaded, permanent rights

// Oversized apparel (2XL and up) costs more to print/stock — flat surcharge
// added to price_cents. Mirrors src/cart.js's isUpchargeSize; never trusts
// whatever price the client sent for the item.
const SIZE_UPCHARGE_CENTS = 400
const UPCHARGE_SIZES = new Set([
  '2XL', 'XXL',
  '3XL', 'XXXL',
  '4XL', 'XXXXL',
  '5XL', 'XXXXXL',
])
function isUpchargeSize(size: string | null | undefined): boolean {
  return !!size && UPCHARGE_SIZES.has(size.trim().toUpperCase())
}

// Printful adds a flat per-ORDER "shipping surcharge" (carrier peak season,
// currently $0.40, US destinations) on top of the rate its /shipping/rates API
// returns, and bills it to us at order time. Without passing it on, every
// Printful order cost us that 40 cents out of pocket (seen on the first real
// order, 2026-11-29: rate $4.95 quoted, $4.95 + $0.40 charged). Printful says
// the 2026 season runs 2026-10-15 to 2027-01-17 (re-check each year). Mirrored
// in get-shipping-rates and create-checkout-session; keep the two in step.
const PRINTFUL_HOLIDAY_SURCHARGE_CENTS = 40
const PRINTFUL_SURCHARGE_START = Date.parse('2026-10-15T00:00:00-07:00')
const PRINTFUL_SURCHARGE_END = Date.parse('2027-01-18T00:00:00-08:00') // exclusive
function printfulSurchargeCents(country: string | null | undefined): number {
  const now = Date.now()
  if (country && country.toUpperCase() !== 'US') return 0
  return now >= PRINTFUL_SURCHARGE_START && now < PRINTFUL_SURCHARGE_END ? PRINTFUL_HOLIDAY_SURCHARGE_CENTS : 0
}

// Sale pricing. Mirrors src/sale.js's activeSale; this is the copy that
// actually decides what gets charged, so the client can never claim a sale.
// Only plain priced products qualify (never Offer Based / Free / Services),
// and only between sale_starts_at and sale_ends_at (either may be null).
function saleBaseCents(product: any, nowMs: number): number {
  const sale = product.sale_price_cents
  const regular = product.price_cents
  if (!Number.isInteger(sale) || sale <= 0) return regular
  if (!Number.isInteger(regular) || sale >= regular) return regular
  if ((product.pricing_mode || 'standard') !== 'standard') return regular
  if (product.category === 'services') return regular
  const starts = product.sale_starts_at ? Date.parse(product.sale_starts_at) : null
  const ends = product.sale_ends_at ? Date.parse(product.sale_ends_at) : null
  if (starts != null && !Number.isNaN(starts) && nowMs < starts) return regular
  if (ends != null && !Number.isNaN(ends) && nowMs >= ends) return regular
  return sale
}

// Audit finding (AUDIT.md Pass 1 LOW): each cart line is packed as
// JSON.stringify(orderItem) into its own Stripe metadata value, and Stripe
// caps every metadata value at 500 characters — title has no length limit
// anywhere in the admin form, and this codebase already has real titles
// 60-90+ characters long. Truncating here (well before that cap — 200/40
// leaves ~90 chars of margin even in a worst-case combination of every
// other field, verified by hand) keeps checkout working instead of Stripe
// rejecting session creation outright for a product with a long enough
// title/size. This only affects the order_items.product_title *snapshot*;
// the real title is still `products.title`, looked up by the id stored
// right alongside it.
function truncateForMetadata(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value
}

    // Re-validate every line against the database instead of trusting
    // whatever price/availability the client sent back — the client only
    // ever picks a product id, size, and quantity.
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = []
    const orderItems: Array<{
      id: string; title: string; category: string | null; size: string | null
      quantity: number; unitAmountCents: number; weightOz: number | null
      printfulSyncVariantId: number | null
    }> = []
    // Transient — only needed to re-quote Printful's shipping rate below,
    // never persisted (order_items stores the sync variant id instead, the
    // one that actually matters after checkout).
    const printfulShippingItems: { variant_id: number; quantity: number }[] = []
    let needsShipping = false
    let needsShippo = false
    let shippoWeightOz = 0
    const discQty: Record<string, number> = {}

    for (const item of items) {
      const product = productsById.get(item.productId)
      if (!product) throw new Error('One of the items in your cart no longer exists.')
      if (!product.published) throw new Error(`"${product.title}" is not available.`)
      if (!product.stripe_product_id) throw new Error(`"${product.title}" has no checkout configured yet.`)
      // Services never reach the cart at all — Offer Based/Reserve for a
      // service go through create-product-payment-session's standalone
      // Stripe session instead, which has no shipping/inventory/line-item
      // concept to fit into. This is a defense-in-depth check; the
      // storefront never routes a service here in the first place.
      if (product.category === 'services') throw new Error(`"${product.title}" isn't purchased through the cart.`)
      if (product.pricing_mode !== 'offer_based' && (!product.price_cents || product.price_cents <= 0)) {
        throw new Error(`"${product.title}" has no price set.`)
      }

      const quantity = Math.max(1, parseInt(item.quantity, 10) || 1)
      if (product.inventory_count != null && product.inventory_count < quantity) {
        throw new Error(`Only ${product.inventory_count} of "${product.title}" left in stock.`)
      }
      // Audit finding (AUDIT.md Pass 4): this used to only check that *some*
      // size string was provided, never that it was actually one of the
      // admin's configured sizes — a stale cart or a modified request could
      // submit any arbitrary string, which got accepted and stored as-is.
      // (Printful items are validated separately below, via the
      // printful_variant_map lookup, which already fails closed.)
      if (product.sizes) {
        const validSizes = product.sizes.split(',').map((s: string) => s.trim()).filter(Boolean)
        if (!item.size || !validSizes.includes(item.size)) {
          throw new Error(`Select a valid size for "${product.title}".`)
        }
      }

      // Two shipping paths: self-fulfilled (weight_oz set, shipped by us via
      // Shippo) or Printful (printful_variant_map set, printed and shipped
      // by Printful). Neither depends on category — apparel, art, music, and
      // pancho picks can each be physical or digital per individual item.
      let printfulSyncVariantId: number | null = null
      if (product.disc_ids?.length) {
        for (const id of product.disc_ids) discQty[id] = (discQty[id] || 0) + quantity
        needsShipping = true
        // Tangible goods: taxed as such even though the category is music.
        try {
          await stripe.products.update(product.stripe_product_id, { tax_code: 'txcd_99999999' })
        } catch (err) {
          console.error(`Failed to set tax code for ${product.stripe_product_id}:`, err)
        }
      } else if (product.printful_variant_map) {
        const key = item.size || 'default'
        const variant = product.printful_variant_map[key]
        if (!variant?.variantId || !variant?.syncVariantId) {
          throw new Error(`"${product.title}" has no Printful variant configured for ${key === 'default' ? 'it' : `size ${key}`}.`)
        }
        printfulSyncVariantId = variant.syncVariantId
        printfulShippingItems.push({ variant_id: variant.variantId, quantity })
        needsShipping = true
      } else if (product.weight_oz != null && product.weight_oz > 0) {
        needsShipping = true
        needsShippo = true
        shippoWeightOz += product.weight_oz * quantity
      } else {
        // Apparel and Printful items are always physical. One with neither a
        // weight nor Printful IDs would fall through here and sell as a
        // download — no shipping address collected, no shipping charge, and
        // nothing ever shipped. Found live (sling-bag, 2026-10-06). Fail closed.
        if (product.category === 'apparel' || ['printful', 'printful-apparel', 'printful-picks'].includes(product.category)) {
          throw new Error(`"${product.title}" isn't available to order right now.`)
        }
        try {
          const taxCode = DIGITAL_TAX_CODE_BY_CATEGORY[product.category] || DEFAULT_DIGITAL_TAX_CODE
          await stripe.products.update(product.stripe_product_id, { tax_code: taxCode })
        } catch (err) {
          // Never block a sale over a tax classification hiccup — worst
          // case this item is taxed as general tangible goods this once.
          console.error(`Failed to set digital tax code for ${product.stripe_product_id}:`, err)
        }
      }

      // Offer Based never trusts the client's chosen amount outright — it's
      // clamped to the admin-set bounds server-side, same "never trust the
      // client" discipline as the size upcharge just below.
      let baseAmountCents = saleBaseCents(product, Date.now())
      if (product.pricing_mode === 'offer_based') {
        const min = product.offer_min_cents ?? 100
        const max = product.offer_max_cents ?? 100000
        const requested = Math.round(Number(item.offerAmountCents))
        if (!Number.isFinite(requested)) throw new Error(`Missing offer amount for "${product.title}".`)
        baseAmountCents = Math.min(Math.max(requested, min), max)
      }
      const unitAmountCents = baseAmountCents + (isUpchargeSize(item.size) ? SIZE_UPCHARGE_CENTS : 0)

      lineItems.push({
        price_data: {
          currency: 'usd',
          product: product.stripe_product_id,
          unit_amount: Math.round(unitAmountCents),
        },
        quantity,
      })

      orderItems.push({
        id: product.id,
        title: truncateForMetadata(product.title, 200),
        category: product.category || null,
        size: item.size ? truncateForMetadata(item.size, 40) : null,
        quantity,
        unitAmountCents,
        weightOz: product.weight_oz != null ? product.weight_oz : null,
        printfulSyncVariantId,
      })
    }

    // Stripe metadata caps each value at 500 chars — pack each cart line into
    // its own JSON-string key instead of many small keys, so a cart with a
    // reasonable number of items comfortably fits the ~50-key limit.
    const metadata: Record<string, string> = { item_count: String(orderItems.length) }
    orderItems.forEach((oi, i) => { metadata[`item_${i}`] = JSON.stringify(oi) })

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: 'payment',
      line_items: lineItems,
      automatic_tax: { enabled: true },
      metadata,
      success_url: `${SITE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/`,
    }

    if (needsShipping) {
      if (!rateId || !toAddress) {
        throw new Error('Missing shipping rate or address for a physical item in your cart.')
      }

      // rateId encodes up to two components joined by "::" — a Shippo rate
      // object id (re-fetchable) and/or a Printful rate id like "STANDARD"
      // (not independently re-fetchable, so it's re-validated by re-quoting
      // Printful below instead). Format comes from get-shipping-rates:
      // plain id = Shippo only, "printful::X" = Printful only, "X::Y" = both.
      // Only discs leave the US; everything we or Printful ship is US only.
      if (String(toAddress.country || '').toUpperCase() !== 'US' && (needsShippo || printfulShippingItems.length > 0)) {
        throw new Error('Only CDs and cassettes ship to Canada. Remove the other items or use a US address.')
      }

      let shippoRateId: string | null = null
      let printfulRateId: string | null = null
      const [baseRateId, discPart] = String(rateId).split('~d:')
      const hasDisc = Object.keys(discQty).length > 0
      if (hasDisc !== !!discPart) throw new Error('Your cart changed. Please pick a shipping rate again.')
      if (baseRateId.startsWith('printful::')) {
        printfulRateId = baseRateId.slice('printful::'.length)
      } else if (baseRateId.includes('::')) {
        const parts = baseRateId.split('::')
        shippoRateId = parts[0]
        printfulRateId = parts[1]
      } else {
        shippoRateId = baseRateId || null
      }

      // rateId comes from the browser: it must pay for exactly the parcels this
      // cart makes, or a trimmed one would skip a shipping charge.
      if (!!shippoRateId !== needsShippo || !!printfulRateId !== printfulShippingItems.length > 0) {
        throw new Error('Your cart changed. Please pick a shipping rate again.')
      }

      let shippingAmountCents = 0
      const labelParts: string[] = []

      if (shippoRateId) {
        const shippoKey = Deno.env.get('SHIPPO_API_KEY')
        if (!shippoKey) throw new Error('Shipping is not configured yet.')

        // Re-fetch the rate server-side instead of trusting whatever amount
        // the client sends back — the client only ever picks a rate ID.
        const rateRes = await fetchWithTimeout(`https://api.goshippo.com/rates/${shippoRateId}`, {
          headers: { 'Authorization': `ShippoToken ${shippoKey}` },
        })
        const rate = await rateRes.json()
        if (!rateRes.ok || !rate?.amount) {
          throw new Error('That shipping option is no longer available. Please pick a rate again.')
        }
        // The amount is only right for the parcel it was quoted for, and the
        // label is later bought on this same rate: a quote made for a smaller
        // cart or another address must not be reused.
        const shipmentRes = await fetchWithTimeout(`https://api.goshippo.com/shipments/${rate.shipment}`, {
          headers: { 'Authorization': `ShippoToken ${shippoKey}` },
        })
        const shipment = await shipmentRes.json()
        if (!shipmentRes.ok || !quoteMatches(shipment, toAddress, shippoWeightOz)) {
          throw new Error('Your cart or address changed. Please pick a shipping rate again.')
        }
        shippingAmountCents += Math.round(parseFloat(rate.amount) * 100)
        labelParts.push(`${rate.provider} ${rate.servicelevel?.name || 'Shipping'}`.trim())
        metadata.shipping_rate_id = shippoRateId
      }

      if (printfulRateId) {
        const printfulKey = Deno.env.get('PRINTFUL_API_KEY')
        if (!printfulKey) throw new Error('Printful is not configured yet.')

        // Printful has no "fetch rate by id" endpoint — re-quote with the
        // actual cart's Printful items (by catalog variant id — confirmed
        // that's what this endpoint requires, not the sync variant id) and
        // match by id, instead of trusting the client-sent amount.
        const pfRateRes = await fetchWithTimeout('https://api.printful.com/shipping/rates', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${printfulKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: {
              address1: toAddress?.street1, address2: toAddress?.street2 || '', city: toAddress?.city,
              state_code: toAddress?.state, country_code: toAddress?.country, zip: toAddress?.zip,
            },
            items: printfulShippingItems,
          }),
        })
        const pfBody = await pfRateRes.json()
        const pfRates = Array.isArray(pfBody?.result) ? pfBody.result : []
        const matchedRate = pfRates.find((r: any) => r.id === printfulRateId)
        if (!pfRateRes.ok || !matchedRate) {
          throw new Error('That shipping option is no longer available. Please pick a rate again.')
        }
        shippingAmountCents += Math.round(parseFloat(matchedRate.rate) * 100) + printfulSurchargeCents(toAddress?.country)
        labelParts.push('Standard Shipping')
        metadata.printful_shipping_rate_id = printfulRateId
      }

      if (hasDisc) {
        // Re-quoted here: the client only ever picks a service name.
        const service = decodeURIComponent(discPart)
        const match = (await fetchDiscRates(toAddress, discQty)).find((r) => r.service === service)
        if (!match) throw new Error('That shipping option is no longer available. Please pick a rate again.')
        shippingAmountCents += Math.round(match.amount * 100)
        labelParts.push(service)
        metadata.disc_items = JSON.stringify(Object.entries(discQty))
        metadata.disc_shipping = service
      }

      const shippingLabel = labelParts.join(' + ')

      metadata.shipping_name = toAddress?.name || ''
      metadata.shipping_street1 = toAddress?.street1 || ''
      metadata.shipping_street2 = toAddress?.street2 || ''
      metadata.shipping_city = toAddress?.city || ''
      metadata.shipping_state = toAddress?.state || ''
      metadata.shipping_zip = toAddress?.zip || ''
      metadata.shipping_country = toAddress?.country || ''
      metadata.shipping_service = shippingLabel

      sessionParams.shipping_options = [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: shippingAmountCents, currency: 'usd' },
          display_name: shippingLabel,
        },
      }]

      // The address was already collected to price the shipping rate, so
      // it's attached to a Customer for Stripe Tax instead of asking for it
      // again on Stripe's page.
      const customer = await stripe.customers.create({
        name: toAddress?.name || undefined,
        address: {
          line1: toAddress?.street1 || undefined,
          line2: toAddress?.street2 || undefined,
          city: toAddress?.city || undefined,
          state: toAddress?.state || undefined,
          postal_code: toAddress?.zip || undefined,
          country: toAddress?.country || undefined,
        },
      })
      sessionParams.customer = customer.id
    } else {
      // No address collected up front for a digital-only cart — let Stripe's
      // own Checkout page collect billing address, which Stripe Tax needs.
      sessionParams.billing_address_collection = 'required'
    }

    const session = await stripe.checkout.sessions.create(sessionParams)

    return new Response(
      JSON.stringify({ url: session.url }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    )

  } catch (error) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    )
  }
})
