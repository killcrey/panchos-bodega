import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

// Sends paid CD / cassette orders to Kunaki and keeps their status current
// (Kunaki has no webhooks and no idempotency key). verify_jwt = false in
// config.toml; every entry point needs the shared secret or an admin login.
//   POST ?mode=new&s=<secret>   {orderId}  from stripe-webhook. Sends the order only
//                               if KUNAKI_AUTO_SUBMIT=true, otherwise emails the owner.
//   POST ?mode=sync&s=<secret>  hourly pg_cron: poll status, alert, email tracking.
//   POST (admin JWT)            {orderId, force?}  the admin "Send CD Order" button.
//   POST ?mode=check&s=<secret>&order=<maker order id>  read-only: proves the login works.
// An order is CLAIMED (status 'sending') before Kunaki is called, and a call whose
// outcome is unknown (timeout, garbled reply) becomes 'check' and is never retried
// automatically. The password only ever travels in the request body.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const KUNAKI_URL = 'https://Kunaki.com/XMLService.ASP'
const BATCH = 25

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
// Kunaki's parser is old; send plain ASCII, XML-escaped.
const xml = (s: unknown) => esc(String(s ?? '').normalize('NFD').replace(/[^\x20-\x7e]/g, ''))
const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const tag = (body: string, name: string) => {
  const m = body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? unxml(m[1].trim()) : null
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function kunaki(body: string): Promise<string> {
  const res = await fetchWithTimeout(KUNAKI_URL, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body })
  return await res.text()
}

function credentials() {
  const user = Deno.env.get('KUNAKI_USER_ID')
  const password = Deno.env.get('KUNAKI_PASSWORD')
  return user && password ? { user, password } : null
}

async function sendEmail(to: string, subject: string, html: string): Promise<boolean> {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  if (!resendKey || !to) return false
  try {
    const res = await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>', to: String(to).split(',').map((s) => s.trim()).filter(Boolean), subject, html }),
    })
    return res.ok
  } catch (err) {
    console.error('disc-sync: email failed', err)
    return false
  }
}

function alertOwner(row: any, problem: string, detail: string): Promise<boolean> {
  const where = [row.shipping_name, [row.shipping_city, row.shipping_state].filter(Boolean).join(', ')].filter(Boolean).join(' - ')
  return sendEmail(Deno.env.get('OWNER_ALERT_EMAIL') ?? '', `CD / cassette order: ${problem}`, `<p><strong>A Bodega CD / cassette order needs attention: ${esc(problem)}</strong></p>
<p>Store order: ${esc(row.id)}<br>
${row.disc_order_id ? `Kunaki order: ${esc(row.disc_order_id)}<br>` : ''}
${where ? `Ship to: ${esc(where)}<br>` : ''}
${detail ? `Detail: ${esc(detail)}` : ''}</p>
<p><a href="https://bodega.theinvisiblepanchos.com/?mode=admin">Admin (Orders)</a> · <a href="https://kunaki.com/">Kunaki</a></p>`)
}

async function submitOrder(supabase: any, orderId: string, force: boolean) {
  const creds = credentials()
  if (!creds) return { ok: false, error: 'The CD maker login is not configured yet.' }

  // Claim first: only one caller can move a row out of these states.
  const from = force ? ['ready', 'failed', 'check', 'sending'] : ['ready', 'failed']
  const { data: claimed, error: claimError } = await supabase
    .from('orders')
    .update({ disc_status: 'sending', disc_error: null, disc_sent_at: new Date().toISOString() })
    .eq('id', orderId)
    .in('disc_status', from)
    .is('disc_order_id', null)
    .is('refund_status', null)
    .select()
  if (claimError) return { ok: false, error: claimError.message }
  const row = claimed?.[0]
  if (!row) return { ok: false, error: 'This order was already sent, is being sent, or was refunded.' }

  const fail = async (status: 'failed' | 'check', message: string) => {
    await supabase.from('orders').update({ disc_status: status, disc_error: message.slice(0, 500) }).eq('id', orderId)
    if (await alertOwner(row, status === 'check' ? 'check Kunaki before resending' : 'was not accepted', message)) {
      await supabase.from('orders').update({ disc_alerted: status }).eq('id', orderId)
    }
    return { ok: false, error: message }
  }

  const items = Array.isArray(row.disc_items) ? row.disc_items : []
  if (!items.length || !row.shipping_street1 || !row.disc_shipping) return await fail('failed', 'The order is missing items, address or shipping method.')

  const request = `<Order><UserId>${xml(creds.user)}</UserId><Password>${xml(creds.password)}</Password><Mode>${xml(Deno.env.get('KUNAKI_MODE') || 'Live')}</Mode>
<Name>${xml(row.shipping_name)}</Name><Company></Company><Address1>${xml(row.shipping_street1)}</Address1><Address2>${xml(row.shipping_street2)}</Address2>
<City>${xml(row.shipping_city)}</City><State_Province>${xml(row.shipping_state)}</State_Province><PostalCode>${xml(row.shipping_zip)}</PostalCode>
<Country>${row.shipping_country === 'CA' ? 'Canada' : 'United States'}</Country><ShippingDescription>${xml(row.disc_shipping)}</ShippingDescription>
${items.map(([id, qty]: [string, number]) => `<Product><ProductId>${xml(id)}</ProductId><Quantity>${xml(qty)}</Quantity></Product>`).join('')}</Order>`

  let body: string
  try {
    body = await kunaki(request)
  } catch (err) {
    return await fail('check', `No reply from Kunaki, so the order may or may not have been placed. ${err instanceof Error ? err.message : err}`)
  }
  const code = tag(body, 'ErrorCode')
  const discOrderId = tag(body, 'OrderId')
  if (code === '0' && discOrderId) {
    await supabase.from('orders').update({ disc_status: 'submitted', disc_order_id: discOrderId, disc_error: null, disc_alerted: null }).eq('id', orderId)
    return { ok: true, discOrderId }
  }
  if (code && code !== '0') return await fail('failed', tag(body, 'ErrorText') || `Kunaki error ${code}.`)
  return await fail('check', 'Kunaki sent a reply that could not be read.')
}

// The maker deletes a product nobody has bought for 180 days. Sent on three set
// days so nothing has to be stored; 2026-12-12 is the proof order, which had them all.
async function remindUnsold(supabase: any) {
  if (new Date().getUTCHours() !== 16) return
  const { data: products } = await supabase.from('products').select('disc_ids').not('disc_ids', 'is', null)
  const { data: orders } = await supabase.from('orders').select('created_at, disc_items').not('disc_order_id', 'is', null)
  const due: string[] = []
  for (const id of new Set<string>((products || []).flatMap((p: any) => p.disc_ids || []))) {
    const last = Math.max(Date.parse('2026-12-12T12:00:00Z'), ...(orders || [])
      .filter((o: any) => (o.disc_items || []).some((item: any) => item[0] === id))
      .map((o: any) => Date.parse(o.created_at)))
    const days = Math.floor((Date.now() - last) / 86400000)
    if ([150, 165, 175].includes(days)) due.push(`${id}: no order for ${days} days`)
  }
  if (due.length) {
    await sendEmail(Deno.env.get('OWNER_ALERT_EMAIL') ?? '', 'CD / cassette products about to be deleted',
      `<p>Kunaki deletes a product that has not been bought for 180 days. Order one copy of each to keep it:</p><p>${due.map(esc).join('<br>')}</p>`)
  }
}

function trackingLink(type: string, id: string): string | null {
  if (/ups/i.test(type)) return `https://www.ups.com/track?tracknum=${encodeURIComponent(id)}`
  if (/fedex/i.test(type)) return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(id)}`
  return null
}

async function checkStatus(supabase: any, row: any) {
  const creds = credentials()
  if (!creds) return { order: row.id, error: 'not configured' }
  const body = await kunaki(`<OrderStatus><UserId>${xml(creds.user)}</UserId><Password>${xml(creds.password)}</Password><OrderId>${xml(row.disc_order_id)}</OrderId></OrderStatus>`)
  const update: Record<string, unknown> = { disc_checked_at: new Date().toISOString() }
  const status = tag(body, 'ErrorCode') === '0' ? (tag(body, 'OrderStatus') || '').toUpperCase() : ''
  if (!status) {
    await supabase.from('orders').update(update).eq('id', row.id)
    return { order: row.id, error: tag(body, 'ErrorText') || 'unreadable reply' }
  }
  update.disc_remote_status = status

  const trackingType = tag(body, 'TrackingType') || ''
  const trackingId = tag(body, 'TrackingId') || ''
  const tracked = trackingId && trackingId.toUpperCase() !== 'NA'

  // Unfunded orders sit PENDING and never ship, so that always gets an email.
  const waited = Date.now() - Date.parse(row.disc_sent_at || row.created_at) > 30 * 60 * 1000
  if ((status === 'DECLINED' || (status === 'PENDING' && waited)) && row.disc_alerted !== status) {
    const detail = status === 'PENDING' ? 'It is waiting for payment. Log in to Kunaki and pay it, or add funds to the account.' : 'Kunaki declined the order.'
    if (await alertOwner(row, status.toLowerCase(), detail)) update.disc_alerted = status
  }

  if (status === 'SHIPPED') {
    if (tracked) {
      update.disc_tracking_type = trackingType
      update.disc_tracking_id = trackingId
    }
    // Close the order unless another parcel (our own label or Printful) is still tracked separately.
    if (!row.shipping_rate_id && !row.printful_order_status && !row.fulfilled_at) update.fulfilled_at = new Date().toISOString()
  }

  // Written before the customer email: a crash must not send that email twice.
  await supabase.from('orders').update(update).eq('id', row.id)

  // Past PENDING (paid) and not shipped or rejected: tell the buyer it is being made, once.
  const firstAccepted = (!row.disc_remote_status || row.disc_remote_status === 'PENDING') && !/PENDING|DECLINED|SHIPPED|CANCEL|VOID|HOLD|ERROR/.test(status)
  if (firstAccepted && row.customer_email && !row.refund_status) {
    await sendEmail(row.customer_email, 'Your Panchos Bodega order is being made', `<div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #111; color: #ccc; padding: 2rem; border: 1px solid #333;">
<h2 style="color: #fff; margin-top: 0;">We're Making It</h2>
<p>Your CD / cassette order is in production. We'll email you when it ships.</p>
<p style="color: #666; font-size: 0.75rem;">— The Invisible Panchos</p></div>`)
  }

  if (status === 'SHIPPED' && row.disc_remote_status !== 'SHIPPED' && row.customer_email) {
    const link = tracked ? trackingLink(trackingType, trackingId) : null
    await sendEmail(row.customer_email, 'Your Panchos Bodega order has shipped', `<div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #111; color: #ccc; padding: 2rem; border: 1px solid #333;">
<h2 style="color: #fff; margin-top: 0;">It's On The Way</h2>
<p>Your CD / cassette order has shipped.</p>
${tracked ? `<p>Tracking: ${link ? `<a href="${link}" style="color: #00ffcc;">${esc(trackingId)}</a>` : esc(trackingId)}</p>` : '<p>This shipping method has no tracking number.</p>'}
<p style="color: #666; font-size: 0.75rem;">— The Invisible Panchos</p></div>`)
  }
  return { order: row.id, status }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const url = new URL(req.url)
    const mode = url.searchParams.get('mode')
    const given = url.searchParams.get('s')
    const secret = Deno.env.get('PRINTFUL_WEBHOOK_SECRET')
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')

    const internal = !!secret && given === secret
    if (!internal) {
      const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '')
      const authClient = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_ANON_KEY') ?? '')
      const { data: { user } } = await authClient.auth.getUser(token)
      if (!user || mode) return json({ error: 'Not allowed.' }, 401)
    }

    if (mode === 'sync') {
      const { data: rows, error } = await supabase
        .from('orders')
        .select('*')
        .not('disc_order_id', 'is', null)
        .or('disc_remote_status.is.null,disc_remote_status.not.in.(SHIPPED,DECLINED)')
        .order('disc_checked_at', { ascending: true, nullsFirst: true })
        .limit(BATCH)
      if (error) throw error
      const results = []
      for (const row of rows || []) {
        try { results.push(await checkStatus(supabase, row)) } catch (err) { results.push({ order: row.id, error: String(err) }) }
      }

      // Paid orders nobody has sent (or a send that died midway): email once.
      const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString()
      const { data: waiting } = await supabase
        .from('orders')
        .select('*')
        .in('disc_status', ['ready', 'sending'])
        .is('disc_alerted', null)
        .is('refund_status', null)
        .lt('created_at', stale)
        .limit(BATCH)
      for (const row of waiting || []) {
        const problem = row.disc_status === 'ready' ? 'waiting to be sent' : 'check Kunaki before resending'
        if (await alertOwner(row, problem, '')) await supabase.from('orders').update({ disc_alerted: row.disc_status }).eq('id', row.id)
      }
      await remindUnsold(supabase)
      return json({ ok: true, checked: results.length, results })
    }

    if (mode === 'check') {
      const creds = credentials()
      if (!creds) return json({ ok: false, error: 'not configured' })
      const body = await kunaki(`<OrderStatus><UserId>${xml(creds.user)}</UserId><Password>${xml(creds.password)}</Password><OrderId>${xml(url.searchParams.get('order'))}</OrderId></OrderStatus>`)
      return json({ ok: tag(body, 'ErrorCode') === '0', error: tag(body, 'ErrorText'), status: tag(body, 'OrderStatus') })
    }

    const { orderId, force } = await req.json()
    if (!orderId) throw new Error('Missing order.')

    if (mode === 'new' && Deno.env.get('KUNAKI_AUTO_SUBMIT') !== 'true') {
      const { data: row } = await supabase.from('orders').select('*').eq('id', orderId).eq('disc_status', 'ready').is('disc_alerted', null).maybeSingle()
      if (row && await alertOwner(row, 'new order waiting to be sent', 'Open the admin and press "Send CD Order".')) {
        await supabase.from('orders').update({ disc_alerted: 'ready' }).eq('id', orderId)
      }
      return json({ ok: true, waiting: true })
    }

    const result = await submitOrder(supabase, orderId, !internal && force === true)
    return json(result, result.ok ? 200 : 400)
  } catch (err) {
    console.error('disc-sync error:', err)
    return json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})
