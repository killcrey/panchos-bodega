import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Where every self-fulfilled package actually ships from. Shippo needs this
// as the rate origin for every quote. Printful ships from its own
// facilities, so it never needs this address.
const ADDRESS_FROM = {
  name: 'Panchos Bodega',
  street1: '3582 Dory Dr',
  city: 'Bonita',
  state: 'CA',
  zip: '91902',
  country: 'US',
  email: 'info@theinvisiblepanchos.com',
  phone: '619-777-8451',
}

// Admins only enter a package weight per self-fulfilled product — every
// such item ships in the same box size. A cart with several is quoted as
// one combined parcel (summed weight) rather than one rate per item — good
// enough for accurate rates without asking for per-product dimensions or
// multi-box packing logic.
const DEFAULT_PARCEL_DIMENSIONS = {
  length: '10',
  width: '8',
  height: '4',
  distance_unit: 'in',
}

async function fetchShippoRates(toAddress: any, totalWeightOz: number, shippoKey: string) {
  const res = await fetch('https://api.goshippo.com/shipments/', {
    method: 'POST',
    headers: { 'Authorization': `ShippoToken ${shippoKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      address_from: ADDRESS_FROM,
      address_to: {
        name: toAddress.name, street1: toAddress.street1, street2: toAddress.street2 || '',
        city: toAddress.city, state: toAddress.state, zip: toAddress.zip, country: toAddress.country,
      },
      parcels: [{ ...DEFAULT_PARCEL_DIMENSIONS, weight: String(totalWeightOz), mass_unit: 'oz' }],
      async: false,
    }),
  })
  const shipment = await res.json()
  if (!res.ok) throw new Error(shipment?.detail || 'Shippo rejected the shipment request.')

  const rates = Array.isArray(shipment.rates) ? shipment.rates : []
  if (rates.length === 0) {
    const addressError = shipment?.address_to?.validation_results?.messages?.[0]?.text
    throw new Error(addressError || 'No shipping rates available for that address.')
  }

  return rates
    .map((rate: any) => ({
      id: rate.object_id,
      provider: rate.provider,
      service: rate.servicelevel?.name || rate.servicelevel?.token || 'Shipping',
      amount: parseFloat(rate.amount),
      estimatedDays: rate.estimated_days ?? null,
    }))
    .sort((a: any, b: any) => a.amount - b.amount)
    .slice(0, 6)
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

async function fetchPrintfulRates(toAddress: any, printfulItems: { variant_id: number; quantity: number }[], printfulKey: string) {
  const res = await fetch('https://api.printful.com/shipping/rates', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${printfulKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient: {
        address1: toAddress.street1, address2: toAddress.street2 || '', city: toAddress.city,
        state_code: toAddress.state, country_code: toAddress.country, zip: toAddress.zip,
      },
      items: printfulItems,
    }),
  })
  const body = await res.json()
  if (!res.ok) throw new Error(body?.result || body?.error?.message || 'Printful rejected the shipping rate request.')

  const rates = Array.isArray(body.result) ? body.result : []
  if (rates.length === 0) throw new Error('No shipping rates available for that address.')

  return rates.map((rate: any) => ({
    id: rate.id,
    provider: '',
    service: (rate.name || rate.id || 'Shipping').replace(/\s*\(Estimated delivery:.*\)\s*/i, '').trim(),
    // The surcharge is per order, and every rate option carries it once.
    amount: parseFloat(rate.rate) + printfulSurchargeCents(toAddress?.country) / 100,
    estimatedDays: rate.maxDeliveryDays ?? rate.minDeliveryDays ?? null,
  })).sort((a: any, b: any) => a.amount - b.amount)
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
    const { items, toAddress } = await req.json()

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Missing cart items.')
    }

    const required = ['name', 'street1', 'city', 'state', 'zip', 'country']
    for (const field of required) {
      if (!toAddress || !toAddress[field] || !String(toAddress[field]).trim()) {
        throw new Error(`Missing shipping address field: ${field}`)
      }
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const productIds = [...new Set(items.map((i: any) => i.productId))]
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, title, weight_oz, printful_variant_map, published, disc_ids')
      .in('id', productIds)

    if (productsError) throw productsError
    const productsById = new Map((products || []).map(p => [p.id, p]))

    // Two fulfillment paths can be mixed in one cart: self-fulfilled physical
    // items (weight_oz set, quoted via Shippo from our own address) and
    // Printful items (printful_variant_map set, quoted via Printful from
    // whichever of their facilities has the item). They can never ship in
    // the same box — they're combined into one quoted total below, not one
    // shipment.
    let totalWeightOz = 0
    const printfulLineItems: { variant_id: number; quantity: number }[] = []

    const discQty: Record<string, number> = {}

    for (const item of items) {
      const product = productsById.get(item.productId)
      if (!product) throw new Error('One of the items in your cart no longer exists.')
      if (!product.published) throw new Error(`"${product.title}" is not available.`)

      const quantity = Math.max(1, parseInt(item.quantity, 10) || 1)

      if (product.disc_ids?.length) {
        for (const id of product.disc_ids) discQty[id] = (discQty[id] || 0) + quantity
      } else if (product.printful_variant_map) {
        const key = item.size || 'default'
        const variant = product.printful_variant_map[key]
        if (!variant?.variantId) {
          throw new Error(`"${product.title}" has no Printful variant configured for ${key === 'default' ? 'it' : `size ${key}`}.`)
        }
        // Printful's shipping-rate API wants the catalog variant id, not the
        // sync variant id — confirmed against the live API.
        printfulLineItems.push({ variant_id: variant.variantId, quantity })
      } else if (product.weight_oz && product.weight_oz > 0) {
        totalWeightOz += product.weight_oz * quantity
      } else {
        throw new Error(`"${product.title}" does not ship — remove it from the shipping quote.`)
      }
    }

    const shippoKey = Deno.env.get('SHIPPO_API_KEY')
    const printfulKey = Deno.env.get('PRINTFUL_API_KEY')

    const hasDisc = Object.keys(discQty).length > 0
    // Only discs leave the US; everything we or Printful ship is US only.
    if (String(toAddress?.country || '').toUpperCase() !== 'US' && (totalWeightOz > 0 || printfulLineItems.length > 0)) {
      throw new Error('Only CDs and cassettes ship to Canada. Remove the other items or use a US address.')
    }
    const [shippoRates, printfulRates, discRates] = await Promise.all([
      totalWeightOz > 0
        ? (shippoKey ? fetchShippoRates(toAddress, totalWeightOz, shippoKey) : Promise.reject(new Error('Shipping is not configured yet.')))
        : Promise.resolve(null),
      printfulLineItems.length > 0
        ? (printfulKey ? fetchPrintfulRates(toAddress, printfulLineItems, printfulKey) : Promise.reject(new Error('Printful is not configured yet.')))
        : Promise.resolve(null),
      hasDisc ? fetchDiscRates(toAddress, discQty) : Promise.resolve(null),
    ])

    let combinedRates: any[]
    if (shippoRates && printfulRates) {
      // Mixed cart — two separate parcels, one quoted total. Pair each
      // Shippo service level with Printful's cheapest rate (Printful
      // typically offers far fewer options than Shippo), summing price and
      // taking the longer of the two delivery estimates since the order
      // isn't complete until both packages arrive.
      const cheapestPrintful = printfulRates[0]
      combinedRates = shippoRates.map((sr: any) => ({
        id: `${sr.id}::${cheapestPrintful.id}`,
        provider: sr.provider,
        service: sr.service,
        amount: (sr.amount + cheapestPrintful.amount).toFixed(2),
        currency: 'USD',
        estimatedDays: Math.max(sr.estimatedDays || 0, cheapestPrintful.estimatedDays || 0) || null,
      }))
    } else if (shippoRates) {
      combinedRates = shippoRates.map((r: any) => ({ ...r, id: r.id, amount: r.amount.toFixed(2), currency: 'USD' }))
    } else if (printfulRates) {
      combinedRates = printfulRates.map((r: any) => ({ ...r, id: `printful::${r.id}`, amount: r.amount.toFixed(2), currency: 'USD' }))
    } else {
      combinedRates = []
    }

    // CD / cassette part of the quote rides on the id as "~d:<service>".
    if (discRates) {
      const tagId = (id: string, service: string) => `${id}~d:${encodeURIComponent(service)}`
      if (combinedRates.length === 0) {
        combinedRates = discRates.map((r) => ({ id: tagId('', r.service), provider: '', service: r.service, amount: r.amount.toFixed(2), currency: 'USD', estimatedDays: r.estimatedDays }))
      } else {
        const cheapest = discRates[0]
        combinedRates = combinedRates.map((r: any) => ({
          ...r,
          id: tagId(r.id, cheapest.service),
          amount: (parseFloat(r.amount) + cheapest.amount).toFixed(2),
          estimatedDays: Math.max(r.estimatedDays || 0, cheapest.estimatedDays || 0) || null,
        }))
      }
    }

    return new Response(
      JSON.stringify({ rates: combinedRates, totalWeightOz }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    )

  } catch (error) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    )
  }
})
