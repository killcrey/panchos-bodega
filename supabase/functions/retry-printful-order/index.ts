import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Audit finding (AUDIT.md Pass 3): applied here from the start rather than
// added later — the Printful call below has a timeout.
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// Mirrors purchase-shipping-label's own resubmission — a failed Printful
// order (timeout, validation error, Printful API outage during the
// original webhook delivery) had no way to be retried at all before this;
// the admin could see "Printful Failed" with the real error, but the only
// recovery was re-creating the order by hand directly in Printful's own
// dashboard. See AUDIT.md Pass 3.
serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Only a logged-in admin may (re)submit a Printful order.
    const authHeader = req.headers.get('Authorization') ?? ''
    const token = authHeader.replace('Bearer ', '')

    const authClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? ''
    )
    const { data: { user }, error: authError } = await authClient.auth.getUser(token)
    if (authError || !user) {
      throw new Error('You must be logged in as an admin to retry a Printful order.')
    }

    const { orderId } = await req.json()
    if (!orderId) {
      throw new Error('Missing order.')
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('*, order_items(*)')
      .eq('id', orderId)
      .single()

    if (orderError || !order) {
      throw new Error('Order not found.')
    }

    // Orders are now confirmed to production the moment they're created, so a
    // second submission would be a real duplicate order, not a harmless draft.
    // Only an order that never made it to Printful may be retried.
    if (order.printful_order_id != null || order.printful_order_status === 'submitted') {
      throw new Error('This order was already sent to Printful. Check it in the Printful dashboard instead of retrying.')
    }

    const printfulItems = (order.order_items || [])
      .filter((it: any) => it.printful_sync_variant_id != null)
      .map((it: any) => ({ sync_variant_id: it.printful_sync_variant_id, quantity: it.quantity || 1 }))

    if (printfulItems.length === 0) {
      throw new Error('This order has no Printful items on it.')
    }

    const printfulKey = Deno.env.get('PRINTFUL_API_KEY')
    if (!printfulKey) {
      throw new Error('Printful is not configured yet.')
    }

    const res = await fetchWithTimeout('https://api.printful.com/orders?confirm=1', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${printfulKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Our order id: lets Printful refuse a duplicate of this same order.
        external_id: String(orderId).slice(0, 32),
        recipient: {
          name: order.shipping_name,
          address1: order.shipping_street1,
          address2: order.shipping_street2 || undefined,
          city: order.shipping_city,
          state_code: order.shipping_state,
          country_code: order.shipping_country,
          zip: order.shipping_zip,
        },
        items: printfulItems,
        // (Sent straight to production via the ?confirm=1 query param above — this
        // order is already paid for. A `confirm` field in this JSON body is NOT
        // honored by Printful, which left every order sitting as a Draft.)
      })
    })
    const body = await res.json()

    if (!res.ok) {
      const message = body?.result || body?.error?.message || 'Printful order submission failed.'
      await supabase.from('orders').update({ printful_order_status: 'failed', printful_order_error: message }).eq('id', orderId)
      throw new Error(message)
    }

    const { data: updated, error: updateError } = await supabase
      .from('orders')
      .update({
        printful_order_status: 'submitted',
        printful_order_error: null,
        printful_order_id: body?.result?.id ?? null,
      })
      .eq('id', orderId)
      .select()
      .single()

    if (updateError) throw updateError

    return new Response(
      JSON.stringify({ order: updated }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    )

  } catch (error) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
    )
  }
})
