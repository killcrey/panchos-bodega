import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

// Keeps orders.printful_order_status equal to what PRINTFUL says, not what we
// last sent it. Three ways in (verify_jwt = false in config.toml):
//   1. Printful webhook  POST ?s=<PRINTFUL_WEBHOOK_SECRET>  {type, data:{order:{id}}}
//      The payload is only a "poke": the real status is ALWAYS re-fetched from
//      Printful's API with our key, so a forged call can at worst cause one
//      harmless lookup. (Printful webhooks carry no signature, only the secret
//      we put in the URL.)
//   2. Safety-net sync  POST ?mode=sync&s=<secret>   (pg_cron every 6 hours, see the migration).
//      Exits right away, with no Printful calls, when there is no unfinished
//      Printful order. Throttled to once per order per 10 minutes, so it is safe
//      if someone else calls it.
//   3. One-time setup   POST ?mode=register&s=<secret>  registers the webhook.
// All three require the secret (fail closed); status is always re-fetched from Printful.
// For every order it fetches it: writes the real status + tracking, CONFIRMS a
// Draft (an order that was never released to production), and emails the owner
// once per problem status (failed / onhold / canceled / still-draft), plus once
// for an order our own submission never got to Printful at all.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const THROTTLE_MS = 10 * 60 * 1000
const BATCH = 25
const DONE_STATUSES = ['fulfilled', 'canceled']
const GOOD_STATUSES = new Set(['pending', 'inprocess', 'partial', 'fulfilled'])
const ALERT_STATUSES = new Set(['failed', 'onhold', 'canceled', 'draft'])
const WEBHOOK_TYPES = [
  'package_shipped', 'package_returned', 'order_updated', 'order_failed',
  'order_canceled', 'order_put_hold', 'order_put_hold_approval', 'order_remove_hold',
]

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

async function printful(path: string, key: string, init: RequestInit = {}) {
  const res = await fetchWithTimeout(`https://api.printful.com${path}`, {
    ...init,
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
  })
  let body: any = null
  try { body = await res.json() } catch { /* non-JSON error page */ }
  return { ok: res.ok, status: res.status, body }
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

async function sendAlert(row: any, status: string, detail: string): Promise<boolean> {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  const to = Deno.env.get('OWNER_ALERT_EMAIL')
  if (!resendKey || !to) {
    console.error(`printful-sync: alert NOT sent (RESEND_API_KEY or OWNER_ALERT_EMAIL missing): order ${row.id} ${status}`)
    return false
  }
  const pfId = row.printful_order_id
  const where = [row.shipping_name, [row.shipping_city, row.shipping_state].filter(Boolean).join(', ')].filter(Boolean).join(' - ')
  const html = `<p><strong>A Bodega order needs attention.</strong></p>
<p>Printful status: <strong>${esc(status.toUpperCase())}</strong><br>
${pfId ? `Printful order: <a href="https://www.printful.com/dashboard/default/orders">PF${esc(pfId)}</a><br>` : 'It never reached Printful.<br>'}
Store order: ${esc(row.id)}<br>
${where ? `Ship to: ${esc(where)}<br>` : ''}
${detail ? `Detail: ${esc(detail)}<br>` : ''}</p>
<p>Open the <a href="https://bodega.theinvisiblepanchos.com/?mode=admin">admin</a> (Orders) to retry, or fix it in Printful.</p>`
  try {
    const res = await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: to.split(',').map((s) => s.trim()).filter(Boolean),
        subject: `Printful order ${status}${pfId ? ` (PF${pfId})` : ''} - needs attention`,
        html,
      }),
    })
    return res.ok
  } catch (err) {
    console.error('printful-sync: alert email failed', err)
    return false
  }
}

// Fetches one order from Printful, confirms it if it is a Draft, and writes the
// truth back. Returns a short summary for the response/log.
async function syncOrder(supabase: any, row: any, key: string) {
  const pfId = row.printful_order_id
  const out: any = { order: row.id, printful: pfId }
  let { ok, status: http, body } = await printful(`/orders/${pfId}`, key)

  if (!ok || !body?.result) {
    const msg = http === 404 ? 'Printful has no order with this id.' : (body?.error?.message || body?.result || `Printful lookup failed (HTTP ${http}).`)
    out.error = String(msg).slice(0, 300)
    await supabase.from('orders').update({ printful_status_checked_at: new Date().toISOString() }).eq('id', row.id)
    // A missing order is a real problem; a transient API error is not worth an email.
    if (http === 404 && row.printful_alerted_status !== 'missing') {
      if (await sendAlert(row, 'missing', out.error)) await supabase.from('orders').update({ printful_alerted_status: 'missing', printful_order_error: out.error }).eq('id', row.id)
    }
    return out
  }

  let result = body.result
  let status: string = String(result.status || '').toLowerCase()
  let error: string | null = result.error ? String(result.error).slice(0, 500) : null

  if (status === 'draft') {
    const conf = await printful(`/orders/${pfId}/confirm`, key, { method: 'POST' })
    if (conf.ok && conf.body?.result) {
      result = conf.body.result
      status = String(result.status || '').toLowerCase()
      out.confirmed = true
    } else {
      error = String(conf.body?.error?.message || conf.body?.result || `Confirm failed (HTTP ${conf.status}).`).slice(0, 500)
      out.confirmError = error
    }
  }

  const shipment = Array.isArray(result.shipments) ? result.shipments.find((s: any) => s?.tracking_number) : null
  const update: Record<string, unknown> = {
    printful_order_status: status,
    printful_order_error: GOOD_STATUSES.has(status) ? null : error,
    printful_status_checked_at: new Date().toISOString(),
  }
  if (shipment && !row.tracking_number) {
    update.tracking_number = String(shipment.tracking_number)
    if (shipment.tracking_url) update.tracking_url = String(shipment.tracking_url)
  }
  if (status === 'fulfilled' && !row.fulfilled_at) update.fulfilled_at = new Date().toISOString()
  if (GOOD_STATUSES.has(status)) update.printful_alerted_status = null // recovered: a later problem should alert again

  if (ALERT_STATUSES.has(status) && row.printful_alerted_status !== status) {
    if (await sendAlert(row, status, error || '')) update.printful_alerted_status = status
    out.alerted = status
  }

  await supabase.from('orders').update(update).eq('id', row.id)
  out.status = status
  return out
}

const COLS = 'id, created_at, shipping_name, shipping_city, shipping_state, printful_order_id, printful_order_status, printful_alerted_status, tracking_number, fulfilled_at'

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const url = new URL(req.url)
    const mode = url.searchParams.get('mode')
    const secret = Deno.env.get('PRINTFUL_WEBHOOK_SECRET')
    const given = url.searchParams.get('s')
    const key = Deno.env.get('PRINTFUL_API_KEY')
    if (!key) return json({ error: 'Printful is not configured yet.' }, 500)

    // Fails closed: every entry point (webhook, sync, register) needs the shared
    // secret, so nobody can trigger a sync or an auto-confirm without it.
    if (!secret) return json({ error: 'printful-sync is not configured yet (PRINTFUL_WEBHOOK_SECRET).' }, 500)
    if (given !== secret) return json({ error: 'Not allowed.' }, 401)

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')

    // One-time: register the webhook with Printful.
    if (mode === 'register') {
      const target = `${Deno.env.get('SUPABASE_URL')}/functions/v1/printful-sync?s=${encodeURIComponent(secret)}`
      const r = await printful('/webhooks', key, { method: 'POST', body: JSON.stringify({ url: target, types: WEBHOOK_TYPES }) })
      return json({ ok: r.ok, http: r.status, types: r.body?.result?.types ?? null, error: r.ok ? null : (r.body?.error?.message || r.body?.result || 'Printful rejected the webhook.') }, r.ok ? 200 : 502)
    }

    // Printful webhook (a poke for ONE order).
    if (req.method === 'POST' && mode !== 'sync') {
      let payload: any = null
      try { payload = await req.json() } catch { /* ignore */ }
      const pfId = payload?.data?.order?.id
      if (!pfId) return json({ ok: true, ignored: true })
      const { data: rows } = await supabase.from('orders').select(COLS).eq('printful_order_id', pfId).limit(1)
      if (!rows || rows.length === 0) return json({ ok: true, ignored: 'not one of our orders' })
      return json({ ok: true, result: await syncOrder(supabase, rows[0], key) })
    }

    // Safety-net sync.
    const cutoff = new Date(Date.now() - THROTTLE_MS).toISOString()
    const { data: rows, error } = await supabase
      .from('orders')
      .select(COLS)
      .not('printful_order_id', 'is', null)
      .not('printful_order_status', 'in', `(${DONE_STATUSES.join(',')})`)
      .or(`printful_status_checked_at.is.null,printful_status_checked_at.lt.${cutoff}`)
      .order('created_at', { ascending: true })
      .limit(BATCH)
    if (error) throw error

    const results = []
    for (const row of rows || []) results.push(await syncOrder(supabase, row, key))

    // Orders OUR submission never got to Printful at all (status 'failed', no
    // Printful id): nothing to poll, so alert once, after a 15 min grace.
    const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    const { data: stuck } = await supabase
      .from('orders')
      .select('id, created_at, shipping_name, shipping_city, shipping_state, printful_order_id, printful_order_error, printful_alerted_status')
      .eq('printful_order_status', 'failed')
      .is('printful_order_id', null)
      .is('printful_alerted_status', null)
      .lt('created_at', stale)
      .limit(BATCH)
    for (const row of stuck || []) {
      if (await sendAlert(row, 'failed', row.printful_order_error || 'Our submission to Printful failed.')) {
        await supabase.from('orders').update({ printful_alerted_status: 'failed' }).eq('id', row.id)
        results.push({ order: row.id, alerted: 'failed (never reached Printful)' })
      }
    }

    return json({ ok: true, checked: results.length, results })
  } catch (err) {
    console.error('printful-sync error:', err)
    return json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})
