import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

// Tracks self-shipped (Shippo label) orders so nobody has to click "Mark Shipped".
// The label is bought automatically when the order is paid (stripe-webhook), so
// the open-orders list empties itself the moment the carrier first scans the
// package. Mirrors printful-sync's design; every entry point needs the shared
// secret (fail closed) and the status is ALWAYS re-fetched from Shippo with our
// key, so an inbound call is only a "poke".
//   1. Shippo webhook   POST ?s=<secret>  {event:'track_updated', data:{carrier, tracking_number}}
//   2. Safety-net sync  POST ?mode=sync&s=<secret>  (pg_cron, every 6 hours)
//   3. One-time setup   POST ?mode=register&s=<secret>  registers the track_updated webhook
// Per order it: stores tracking_status, sets fulfilled_at on the first carrier
// scan (TRANSIT or DELIVERED), and emails the owner ONCE per problem: carrier
// says FAILURE/RETURNED, the label could not be bought, or a bought label has not
// been scanned 72 h after the order (probably never dropped off).

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const THROTTLE_MS = 10 * 60 * 1000
const BATCH = 25
const NOT_SCANNED_AFTER_MS = 72 * 60 * 60 * 1000
const TRACK_WINDOW_MS = 45 * 24 * 60 * 60 * 1000
const SCANNED = new Set(['TRANSIT', 'DELIVERED'])
const PROBLEM = new Set(['FAILURE', 'RETURNED'])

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

async function shippo(path: string, key: string, init: RequestInit = {}) {
  const res = await fetchWithTimeout(`https://api.goshippo.com${path}`, {
    ...init,
    headers: { 'Authorization': `ShippoToken ${key}`, 'Content-Type': 'application/json' },
  })
  let body: any = null
  try { body = await res.json() } catch { /* non-JSON */ }
  return { ok: res.ok, status: res.status, body }
}

// orders.shipping_service is "<provider> <service level>", e.g. "USPS Ground
// Advantage". The webhook carries the carrier token itself; this is only for
// the safety-net poll.
function carrierFromService(service: string | null | undefined): string | null {
  const s = String(service || '').toLowerCase()
  if (s.startsWith('usps')) return 'usps'
  if (s.startsWith('ups')) return 'ups'
  if (s.startsWith('fedex')) return 'fedex'
  if (s.startsWith('dhl')) return 'dhl_express'
  return null
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

async function sendAlert(row: any, kind: string, detail: string): Promise<boolean> {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  const to = Deno.env.get('OWNER_ALERT_EMAIL')
  if (!resendKey || !to) {
    console.error(`shippo-sync: alert NOT sent (RESEND_API_KEY or OWNER_ALERT_EMAIL missing): order ${row.id} ${kind}`)
    return false
  }
  const where = [row.shipping_name, [row.shipping_city, row.shipping_state].filter(Boolean).join(', ')].filter(Boolean).join(' - ')
  const html = `<p><strong>A self-shipped Bodega order needs attention.</strong></p>
<p>Problem: <strong>${esc(kind)}</strong><br>
Store order: ${esc(row.id)}<br>
${row.tracking_number ? `Tracking: ${esc(row.tracking_number)}<br>` : ''}
${where ? `Ship to: ${esc(where)}<br>` : ''}
${detail ? `Detail: ${esc(detail)}<br>` : ''}</p>
<p>Open the <a href="https://bodega.theinvisiblepanchos.com/?mode=admin">admin</a> (Orders) to print the label or retry it.</p>`
  try {
    const res = await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: to.split(',').map((s) => s.trim()).filter(Boolean),
        subject: `Bodega order ${kind} - needs attention`,
        html,
      }),
    })
    return res.ok
  } catch (err) {
    console.error('shippo-sync: alert email failed', err)
    return false
  }
}

async function syncOrder(supabase: any, row: any, key: string, carrierHint?: string | null) {
  const out: any = { order: row.id }
  const carrier = carrierHint || carrierFromService(row.shipping_service)
  if (!carrier || !row.tracking_number) { out.skipped = 'no carrier or tracking number'; return out }

  const { ok, status: http, body } = await shippo(`/tracks/${carrier}/${encodeURIComponent(row.tracking_number)}`, key)
  const now = new Date().toISOString()
  if (!ok || !body) {
    out.error = String(body?.detail || body?.error || `Shippo lookup failed (HTTP ${http}).`).slice(0, 200)
    await supabase.from('orders').update({ tracking_checked_at: now }).eq('id', row.id)
    return out
  }

  const status = String(body.tracking_status?.status || 'UNKNOWN').toUpperCase()
  const update: Record<string, unknown> = { tracking_status: status, tracking_checked_at: now }
  if (SCANNED.has(status) && !row.fulfilled_at) update.fulfilled_at = body.tracking_status?.status_date || now
  if (SCANNED.has(status)) update.tracking_alerted_status = null // moving again: a later problem should alert

  let kind: string | null = null
  let detail = ''
  if (PROBLEM.has(status)) { kind = `carrier says ${status}`; detail = String(body.tracking_status?.status_details || '').slice(0, 200) }
  else if (!SCANNED.has(status) && row.label_status === 'purchased' && Date.now() - Date.parse(row.created_at) > NOT_SCANNED_AFTER_MS) {
    kind = 'label bought but not scanned by the carrier'
    detail = 'It was paid more than 72 hours ago and the carrier has no scan yet. Was it dropped off?'
  }
  if (kind && row.tracking_alerted_status !== kind) {
    if (await sendAlert(row, kind, detail)) update.tracking_alerted_status = kind
    out.alerted = kind
  }

  await supabase.from('orders').update(update).eq('id', row.id)
  out.status = status
  return out
}

const COLS = 'id, created_at, shipping_name, shipping_city, shipping_state, shipping_service, tracking_number, label_status, fulfilled_at, tracking_status, tracking_alerted_status'

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const url = new URL(req.url)
    const mode = url.searchParams.get('mode')
    const secret = Deno.env.get('SHIPPO_WEBHOOK_SECRET') ?? Deno.env.get('PRINTFUL_WEBHOOK_SECRET')
    const given = url.searchParams.get('s')
    const key = Deno.env.get('SHIPPO_API_KEY')
    if (!key) return json({ error: 'Shippo is not configured yet.' }, 500)
    // Fails closed: every entry point needs the shared secret.
    if (!secret) return json({ error: 'shippo-sync is not configured yet (webhook secret).' }, 500)
    if (given !== secret) return json({ error: 'Not allowed.' }, 401)

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')

    if (mode === 'register') {
      const target = `${Deno.env.get('SUPABASE_URL')}/functions/v1/shippo-sync?s=${encodeURIComponent(secret)}`
      const r = await shippo('/webhooks/', key, { method: 'POST', body: JSON.stringify({ event: 'track_updated', url: target, active: true, is_test: false }) })
      return json({ ok: r.ok, http: r.status, event: r.body?.event ?? null, error: r.ok ? null : String(r.body?.detail || r.body?.error || 'Shippo rejected the webhook.').slice(0, 200) }, r.ok ? 200 : 502)
    }

    // Shippo webhook: a poke for ONE tracking number.
    if (req.method === 'POST' && mode !== 'sync') {
      let payload: any = null
      try { payload = await req.json() } catch { /* ignore */ }
      const number = payload?.data?.tracking_number
      if (!number) return json({ ok: true, ignored: true })
      const { data: rows } = await supabase.from('orders').select(COLS).eq('tracking_number', number).eq('label_status', 'purchased').limit(1)
      if (!rows || rows.length === 0) return json({ ok: true, ignored: 'not one of our labels' })
      return json({ ok: true, result: await syncOrder(supabase, rows[0], key, payload?.data?.carrier || null) })
    }

    // Safety-net sync: labels bought but not yet delivered/returned.
    const cutoff = new Date(Date.now() - THROTTLE_MS).toISOString()
    const recent = new Date(Date.now() - TRACK_WINDOW_MS).toISOString()
    const { data: rows, error } = await supabase
      .from('orders')
      .select(COLS)
      .eq('label_status', 'purchased')
      .not('tracking_number', 'is', null)
      .gt('created_at', recent)
      .or('tracking_status.is.null,tracking_status.not.in.(DELIVERED,RETURNED)')
      .or(`tracking_checked_at.is.null,tracking_checked_at.lt.${cutoff}`)
      .order('created_at', { ascending: true })
      .limit(BATCH)
    if (error) throw error

    const results = []
    for (const row of rows || []) results.push(await syncOrder(supabase, row, key))

    // The label could not be bought at all (nothing to poll): alert once after 15 min.
    const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    const { data: failed } = await supabase
      .from('orders')
      .select('id, created_at, shipping_name, shipping_city, shipping_state, tracking_number, label_error, tracking_alerted_status')
      .eq('label_status', 'failed')
      .is('fulfilled_at', null)
      .is('tracking_alerted_status', null)
      .lt('created_at', stale)
      .limit(BATCH)
    for (const row of failed || []) {
      if (await sendAlert(row, 'shipping label could not be bought', row.label_error || '')) {
        await supabase.from('orders').update({ tracking_alerted_status: 'label failed' }).eq('id', row.id)
        results.push({ order: row.id, alerted: 'label failed' })
      }
    }

    return json({ ok: true, checked: results.length, results })
  } catch (err) {
    console.error('shippo-sync error:', err)
    return json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})
