import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import Stripe from "https://esm.sh/stripe@11.1.0?target=deno"

// timeout (ms) — audit finding (AUDIT.md Pass 3): no call anywhere in this
// file had one, so a hung Stripe/Shippo/Printful/Resend endpoint could
// block this handler indefinitely, right up to the Edge Function
// platform's own execution ceiling — the one scenario where Stripe would
// actually get something other than the always-200 response and retry the
// event, re-running everything (including the now-idempotency-guarded
// inventory decrement) a second time for no reason.
const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') as string, {
  apiVersion: '2022-11-15',
  httpClient: Stripe.createFetchHttpClient(),
  timeout: 15000,
})

// Deno doesn't have Node's synchronous crypto APIs, so signature
// verification has to go through Stripe's async + Web Crypto path.
const cryptoProvider = Stripe.createSubtleCryptoProvider()

// Every raw fetch() to Shippo/Printful/Resend below goes through this —
// see the timeout comment above the Stripe client construction.
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// Mirrors the same helper in free-download/index.ts and
// sync-game-signups/index.ts — every real purchase (cart order or the older
// static Payment Link) and every tip lands the buyer's email in the same
// shared Resend Audience. RESEND_CONTACTS_API_KEY is a separate, more
// broadly-scoped key from RESEND_API_KEY (confirmed live: the latter is
// send-only and 401s on any Audiences/Contacts call).
// `audienceIdEnvVar` defaults to the shared list every source feeds
// (RESEND_AUDIENCE_ID); the purchase-confirmation call site also passes
// RESEND_BUYERS_AUDIENCE_ID so real buyers land in a second, addressable
// list — Resend's Contacts API has no per-contact tag/property that
// persists (confirmed live: sending `properties` on create/update round-
// trips back as `{}`), so a separate Audience is the only real
// segmentation primitive it has.
async function addContactToAudience(email: string, audienceIdEnvVar: string = 'RESEND_AUDIENCE_ID') {
  const resendKey = Deno.env.get('RESEND_CONTACTS_API_KEY')
  const audienceId = Deno.env.get(audienceIdEnvVar)
  if (!resendKey || !audienceId) return

  try {
    const res = await fetchWithTimeout(`https://api.resend.com/audiences/${audienceId}/contacts`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, unsubscribed: false }),
    })
    if (!res.ok) {
      console.error(`Failed to add ${email} to Resend audience (${audienceIdEnvVar}):`, await res.text())
    }
  } catch (err) {
    console.error('Failed to add contact to Resend audience:', err)
  }
}

// Mirrors the same helper in free-download/index.ts. Resend has no managed
// unsubscribe endpoint for transactional /emails sends (only Broadcasts
// honor a contact's `unsubscribed` flag — confirmed against Resend's own
// docs, which say to build and host this yourself), so this signs an
// email with UNSUBSCRIBE_SECRET and points at the `unsubscribe` function,
// which verifies the signature and flips `unsubscribed: true` across every
// Resend Audience at once.
async function buildUnsubscribeUrl(email: string): Promise<string> {
  const secret = Deno.env.get('UNSUBSCRIBE_SECRET') ?? ''
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(email.toLowerCase()))
  const token = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
  const base = Deno.env.get('SUPABASE_URL') ?? ''
  return `${base}/functions/v1/unsubscribe?email=${encodeURIComponent(email)}&token=${token}`
}

// Buys the actual shipping label from Shippo using the exact rate the buyer
// already paid for, and writes the result onto the order row. A failure here
// never fails the webhook — the payment already succeeded, so the order
// stays recorded with label_status 'failed' and the admin can retry it from
// the panel instead of the order silently vanishing.
async function purchaseLabelForOrder(
  supabase: ReturnType<typeof createClient>,
  orderId: string,
  rateId: string | null,
  shippoKey: string | undefined
) {
  if (!shippoKey || !rateId) {
    await supabase.from('orders').update({
      label_status: 'failed',
      label_error: !shippoKey ? 'Shipping is not configured yet.' : 'No shipping rate on this order.'
    }).eq('id', orderId)
    return
  }

  try {
    const res = await fetchWithTimeout('https://api.goshippo.com/transactions/', {
      method: 'POST',
      headers: {
        'Authorization': `ShippoToken ${shippoKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ rate: rateId, label_file_type: 'PDF', async: false })
    })
    const txn = await res.json()

    if (!res.ok || txn.status !== 'SUCCESS') {
      const message = Array.isArray(txn?.messages)
        ? txn.messages.map((m: { text: string }) => m.text).join('; ')
        : (txn?.status || 'Label purchase failed.')
      await supabase.from('orders').update({ label_status: 'failed', label_error: message }).eq('id', orderId)
      return
    }

    await supabase.from('orders').update({
      label_status: 'purchased',
      label_error: null,
      label_url: txn.label_url,
      tracking_number: txn.tracking_number,
      tracking_url: txn.tracking_url_provider || null
    }).eq('id', orderId)
  } catch (err) {
    await supabase.from('orders').update({
      label_status: 'failed',
      label_error: err instanceof Error ? err.message : String(err)
    }).eq('id', orderId)
  }
}

// Submits the Printful items in an order to Printful's own Orders API so
// they get printed and shipped automatically — no admin action needed,
// unlike the Shippo label above. A failure here never fails the webhook;
// the payment already succeeded, so the order stays recorded with
// printful_order_status 'failed' and the admin can see it needs a manual
// resubmission instead of the order silently never reaching Printful.
async function submitPrintfulOrder(
  supabase: ReturnType<typeof createClient>,
  orderId: string,
  recipient: { name: string; street1: string; street2: string; city: string; state: string; zip: string; country: string },
  items: { sync_variant_id: number; quantity: number }[],
  printfulKey: string | undefined
) {
  if (!printfulKey || items.length === 0) {
    await supabase.from('orders').update({
      printful_order_status: 'failed',
      printful_order_error: !printfulKey ? 'Printful is not configured yet.' : 'No Printful items on this order.'
    }).eq('id', orderId)
    return
  }

  try {
    const res = await fetchWithTimeout('https://api.printful.com/orders?confirm=1', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${printfulKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Our order id: lets Printful refuse a duplicate of this same order.
        external_id: String(orderId).slice(0, 32),
        recipient: {
          name: recipient.name,
          address1: recipient.street1,
          address2: recipient.street2 || undefined,
          city: recipient.city,
          state_code: recipient.state,
          country_code: recipient.country,
          zip: recipient.zip,
        },
        items,
        // (Sent straight to production via the ?confirm=1 query param above — this
        // order is already paid for. A `confirm` field in this JSON body is NOT
        // honored by Printful, which left every order sitting as a Draft.)
      })
    })
    const body = await res.json()

    if (!res.ok) {
      const message = body?.result || body?.error?.message || 'Printful order submission failed.'
      await supabase.from('orders').update({ printful_order_status: 'failed', printful_order_error: message }).eq('id', orderId)
      return
    }

    await supabase.from('orders').update({
      printful_order_status: 'submitted',
      printful_order_error: null,
      printful_order_id: body?.result?.id ?? null,
    }).eq('id', orderId)
  } catch (err) {
    await supabase.from('orders').update({
      printful_order_status: 'failed',
      printful_order_error: err instanceof Error ? err.message : String(err)
    }).eq('id', orderId)
  }
}

// Mirrors the same helpers in secure-download/index.ts and download-zip/index.ts.
// A zip link is signed (HMAC over session + product + expiry, using
// UNSUBSCRIBE_SECRET with a "zip|" prefix) and only ever minted after the
// payment was verified, so download-zip needs no Stripe call of its own.
async function buildZipUrl(sessionId: string, stripeProductId: string, ttlSeconds: number): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(Deno.env.get('UNSUBSCRIBE_SECRET') ?? ''),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`zip|${sessionId}|${stripeProductId}|${exp}`))
  const token = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
  const base = Deno.env.get('SUPABASE_URL') ?? ''
  return `${base}/functions/v1/download-zip?s=${encodeURIComponent(sessionId)}&p=${encodeURIComponent(stripeProductId)}&e=${exp}&t=${token}`
}

// The public URL stored on a product row -> the object's path in audio-vault.
function pathFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const marker = '/storage/v1/object/public/audio-vault/'
  const idx = url.indexOf(marker)
  if (idx === -1) return null
  try { return decodeURIComponent(url.slice(idx + marker.length).split('?')[0]) } catch { return url.slice(idx + marker.length).split('?')[0] }
}

// Small centered logo at the top of every customer email. A PNG on purpose —
// the site's own logo files are WebP, which some mail apps (Outlook desktop)
// can't show. Mirrors the same helper in free-download/index.ts.
function emailLogoHTML(): string {
  const base = Deno.env.get('SUPABASE_URL') ?? ''
  return `<div style="text-align: center; margin: 0 0 1.5rem 0;"><img src="${base}/storage/v1/object/public/bodega-images/email-logo.png" alt="Panchos Bodega" width="180" style="display: inline-block; width: 180px; max-width: 60%; height: auto; border: 0;"></div>`
}

// Works out which digital files a purchased product should deliver and builds
// the download block for the confirmation email: a single signed link for a
// one-file product, or ONE signed zip link for anything with more than one file.
async function buildDownloadBlockForProduct(
  supabase: ReturnType<typeof createClient>,
  product: { id?: string; name?: string; metadata?: Record<string, string> } | null | undefined,
  sessionId: string
): Promise<{ title: string; files: { name: string; url: string }[] } | null> {
  const metadata = product?.metadata || {}

  // The files a buyer gets come from the product's CURRENT files in the
  // database, not the copy saved on the Stripe product when its Checkout ID
  // was generated (that copy goes stale as soon as audio is replaced in the
  // admin — two live albums ended up pointing at deleted files). Stripe's copy
  // is only a fallback for a product with no database row. Same logic as
  // secure-download (the post-payment page).
  let filenames: string[] = []
  let rowFound = false
  if (product?.id) {
    const { data: row } = await supabase
      .from('products')
      .select('download_files, tracklist_snippets, audio_preview_url')
      .eq('stripe_product_id', product.id)
      .maybeSingle()
    if (row) {
      rowFound = true
      const dl = Array.isArray(row.download_files) ? row.download_files : []
      const tr = Array.isArray(row.tracklist_snippets) ? row.tracklist_snippets : []
      const rowItems = dl.length ? dl : tr
      filenames = (rowItems.length ? rowItems.map((i: { url: string }) => pathFromUrl(i.url)) : [pathFromUrl(row.audio_preview_url)]).filter(Boolean) as string[]
    }
  }
  if (!rowFound && filenames.length === 0) {
    if (metadata.file_count) {
      const count = parseInt(metadata.file_count, 10)
      for (let i = 0; i < count; i++) {
        if (metadata[`file_${i}`]) filenames.push(metadata[`file_${i}`])
      }
    } else if (metadata.file) {
      filenames.push(metadata.file)
    }
  }

  if (filenames.length === 0) return null

  // More than one file: one .zip (assembled on the fly by download-zip), good
  // for 7 days — an emailed link the buyer may open much later.
  if (filenames.length > 1 && product?.id) {
    const zipTitle = (product.name || 'Download').replace(/[^A-Za-z0-9._ -]/g, '_').trim() || 'Download'
    return { title: product.name || 'Download', files: [{ name: `${zipTitle}.zip`, url: await buildZipUrl(sessionId, product.id, 60 * 60 * 24 * 7) }] }
  }

  const files: { name: string; url: string }[] = []
  for (const path of filenames) {
    const downloadFilename = path.replace(/^\d+-/, '')
    // 24 hours — this is an emailed link the buyer may open later, not the
    // immediate post-payment success page (which uses a shorter window).
    const { data, error } = await supabase
      .storage
      .from('audio-vault')
      .createSignedUrl(path, 60 * 60 * 24, { download: downloadFilename })
    if (error || !data) continue
    files.push({ name: downloadFilename, url: data.signedUrl })
  }

  return files.length > 0 ? { title: product?.name || 'Download', files } : null
}

// A listing can give digital products away with it (products.includes_download_of):
// the buyer gets their CURRENT files, plus the listing's own if it has any.
// Mirrored in stripe-webhook and secure-download.
async function digitalSources(supabase: any, product: any): Promise<any[]> {
  if (!product?.id) return [product]
  const { data: row } = await supabase.from('products').select('includes_download_of, download_files, tracklist_snippets, audio_preview_url').eq('stripe_product_id', product.id).maybeSingle()
  if (!row?.includes_download_of?.length) return [product]
  const hasOwn = !!(row.download_files?.length || row.tracklist_snippets?.length || row.audio_preview_url)
  const { data: albums } = await supabase.from('products').select('title, stripe_product_id').in('id', row.includes_download_of)
  const bonus = (albums || []).filter((a: any) => a.stripe_product_id).map((a: any) => ({ id: a.stripe_product_id, name: a.title }))
  return hasOwn ? [product, ...bonus] : bonus
}

function money(cents: number | null | undefined): string {
  return `$${(((cents ?? 0)) / 100).toFixed(2)}`
}

// Admin-editable note (site_settings) appended near the sign-off of the
// order confirmation and tip thank-you emails — blank/null means no note,
// not an error, so every email works the same whether or not one is set.
function customMessageBlockHTML(message: string | null | undefined): string {
  if (!message) return ''
  return `
    <div style="margin: 1.5rem 0 0 0; padding-top: 1.5rem; border-top: 1px solid #444;">
      <p style="color: #ccc; font-size: 0.85rem; font-style: italic; line-height: 1.6; margin: 0;">${message}</p>
    </div>
  `
}

// Tells the owner about every new store order. Never fails the webhook.
async function sendNewOrderEmail(session: any, lineRows: { title: string; quantity: number; amount: number }[]) {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  const to = Deno.env.get('OWNER_ALERT_EMAIL')
  if (!resendKey || !to) return
  const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const meta = session.metadata || {}
  const shipTo = meta.shipping_street1 ? [meta.shipping_name, meta.shipping_city, meta.shipping_state, meta.shipping_country].filter(Boolean).join(', ') : ''
  const items = lineRows.map(r => `${r.quantity} &times; ${esc(r.title)} (${money(r.amount)})`).join('<br>')
  try {
    const res = await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: to.split(',').map((s) => s.trim()).filter(Boolean),
        subject: `New Bodega order: ${money(session.amount_total)}${lineRows[0] ? ` - ${lineRows[0].title}` : ''}`,
        html: `<p><strong>New order: ${money(session.amount_total)}</strong></p><p>${items || 'Items could not be read - check Stripe.'}</p>
<p>Buyer: ${esc(session.customer_details?.email)}<br>${shipTo ? `Ship to: ${esc(shipTo)}` : 'No shipping (digital)'}</p>
<p><a href="https://bodega.theinvisiblepanchos.com/?mode=admin">Admin (Orders)</a></p>`,
      }),
    })
    if (!res.ok) console.error('new-order email refused', res.status)
  } catch (err) {
    console.error('new-order email failed', err)
  }
}

async function sendOrderConfirmationEmail(
  email: string,
  data: {
    lineRows: { title: string; quantity: number; amount: number; image?: string | null }[]
    downloadBlocks: { title: string; files: { name: string; url: string }[] }[]
    subtotalCents: number | null
    taxCents: number | null
    shippingCents: number | null
    totalCents: number | null
    shippingAddress: { name: string; street1: string; street2: string; city: string; state: string; zip: string; country: string } | null
    customMessage?: string | null
    orderPageUrl?: string | null
  }
) {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  if (!resendKey) return

  const unsubscribeUrl = await buildUnsubscribeUrl(email)

  // Each item gets its product photo to the left of the title (when it has
  // one). The totals rows below span both left columns (colspan) to line up.
  const itemRows = data.lineRows.map(row => `
    <tr>
      <td style="padding: 0.5rem 0.9rem 0.5rem 0; width: 88px; vertical-align: middle;">${row.image ? `<img src="${row.image}" alt="" width="88" height="88" style="display: block; width: 88px; height: 88px; object-fit: cover; border-radius: 4px; border: 0;">` : ''}</td>
      <td style="padding: 0.5rem 0; color: #fff; font-size: 0.85rem; vertical-align: middle;">${row.title}${row.quantity > 1 ? ` &times; ${row.quantity}` : ''}</td>
      <td style="padding: 0.5rem 0; color: #ccc; font-size: 0.85rem; text-align: right; white-space: nowrap; vertical-align: middle;">${money(row.amount)}</td>
    </tr>
  `).join('')

  const totalsRows = [
    data.shippingCents != null ? `<tr><td colspan="2" style="padding: 0.2rem 0; color: #999; font-size: 0.8rem;">Shipping</td><td style="padding: 0.2rem 0; color: #999; font-size: 0.8rem; text-align: right;">${money(data.shippingCents)}</td></tr>` : '',
    data.taxCents != null ? `<tr><td colspan="2" style="padding: 0.2rem 0; color: #999; font-size: 0.8rem;">Tax</td><td style="padding: 0.2rem 0; color: #999; font-size: 0.8rem; text-align: right;">${money(data.taxCents)}</td></tr>` : '',
    `<tr><td colspan="2" style="padding: 0.5rem 0 0 0; color: #fff; font-size: 0.95rem; font-weight: bold; border-top: 1px solid #444;">Total</td><td style="padding: 0.5rem 0 0 0; color: #00ffcc; font-size: 0.95rem; font-weight: bold; text-align: right; border-top: 1px solid #444;">${money(data.totalCents)}</td></tr>`,
  ].join('')

  const downloadsHTML = data.downloadBlocks.length > 0 ? `
    <div style="margin: 1.5rem 0; padding-top: 1.5rem; border-top: 1px solid #444;">
      <p style="font-size: 0.75rem; color: #00ffcc; text-transform: uppercase; letter-spacing: 1px; margin: 0 0 0.75rem 0;">Your Downloads</p>
      ${data.downloadBlocks.map(block => `
        <p style="margin: 0 0 0.5rem 0; color: #ccc; font-size: 0.8rem;">${block.title}</p>
        <div style="margin: 0 0 1rem 0;">
          ${block.files.map(f => `<p style="margin: 0.2rem 0;"><a href="${f.url}" style="color: #00ffcc;">${f.name}</a></p>`).join('')}
        </div>
      `).join('')}
      <p style="font-size: 0.7rem; color: #888; margin-top: 0.5rem;">Single-file links are good for 24 hours; album .zip links for 7 days. An album downloads as one .zip file — unzip it to get every track. Right-click (or tap and hold) a link and choose "Save Link As" / "Download Linked File" to save it.</p>
      ${data.orderPageUrl ? `<p style="font-size: 0.75rem; color: #ccc; margin-top: 0.75rem;">Link expired? <a href="${data.orderPageUrl}" style="color: #00ffcc;">Open your order page</a> for fresh ones, any time. Keep this email; anyone with that link can download.</p>` : ''}
    </div>
  ` : ''

  const addressHTML = data.shippingAddress ? `
    <div style="margin: 1.5rem 0; padding-top: 1.5rem; border-top: 1px solid #444;">
      <p style="font-size: 0.75rem; color: #00ffcc; text-transform: uppercase; letter-spacing: 1px; margin: 0 0 0.5rem 0;">Shipping To</p>
      <p style="margin: 0; color: #ccc; font-size: 0.8rem; line-height: 1.5;">
        ${data.shippingAddress.name}<br>
        ${data.shippingAddress.street1}${data.shippingAddress.street2 ? ` ${data.shippingAddress.street2}` : ''}<br>
        ${data.shippingAddress.city}, ${data.shippingAddress.state} ${data.shippingAddress.zip}<br>
        ${data.shippingAddress.country}
      </p>
      <p style="font-size: 0.7rem; color: #888; margin-top: 0.5rem;">We'll email you when your package ships, with tracking when the shipping method has it.</p>
    </div>
  ` : ''

  const html = `
    <div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #111; padding: 2rem; border: 1px solid #333;">
      ${emailLogoHTML()}
      <h2 style="letter-spacing: 1px; color: #fff; margin: 0 0 0.25rem 0;">Order Confirmed</h2>
      <p style="color: #888; font-size: 0.8rem; margin: 0 0 1.5rem 0;">Thanks for shopping the Bodega.</p>
      <table style="width: 100%; border-collapse: collapse;">
        ${itemRows}
        ${totalsRows}
      </table>
      ${downloadsHTML}
      ${addressHTML}
      ${customMessageBlockHTML(data.customMessage)}
      <p style="margin-top: 2rem; color: #666; font-size: 0.75rem;">— The Invisible Panchos</p>
      <p style="margin-top: 1rem; color: #555; font-size: 0.65rem;"><a href="${unsubscribeUrl}" style="color: #555;">Unsubscribe from our mailing list</a></p>
    </div>
  `

  try {
    await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: [email],
        subject: 'Your Panchos Bodega order confirmation',
        html,
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        }
      })
    })
  } catch (err) {
    console.error('Failed to send order confirmation email:', err)
  }
}

async function sendTipThankYouEmail(email: string, amountCents: number, name: string | null, customMessage?: string | null) {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  if (!resendKey) return

  const unsubscribeUrl = await buildUnsubscribeUrl(email)

  const html = `
    <div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #111; padding: 2rem; border: 1px solid #333;">
      ${emailLogoHTML()}
      <h2 style="letter-spacing: 1px; color: #fff; margin: 0 0 0.25rem 0;">Thank You${name ? `, ${name}` : ''}</h2>
      <p style="color: #888; font-size: 0.8rem; margin: 0 0 1.5rem 0;">Your support keeps the Bodega lit.</p>
      <table style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="padding: 0.5rem 0 0 0; color: #fff; font-size: 0.95rem; font-weight: bold; border-top: 1px solid #444;">Your Tip</td>
          <td style="padding: 0.5rem 0 0 0; color: #00ffcc; font-size: 0.95rem; font-weight: bold; text-align: right; border-top: 1px solid #444;">${money(amountCents)}</td>
        </tr>
      </table>
      <p style="margin: 1.5rem 0 0 0; color: #ccc; font-size: 0.8rem; line-height: 1.6;">
        No album to download and nothing shipping out on this one — just us, genuinely grateful.
        Every dollar goes straight back into making the next thing.
      </p>
      ${customMessageBlockHTML(customMessage)}
      <p style="margin-top: 2rem; color: #666; font-size: 0.75rem;">&mdash; The Invisible Panchos</p>
      <p style="margin-top: 1rem; color: #555; font-size: 0.65rem;"><a href="${unsubscribeUrl}" style="color: #555;">Unsubscribe from our mailing list</a></p>
    </div>
  `

  try {
    await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: [email],
        subject: 'Thanks for the tip',
        html,
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        }
      })
    })
  } catch (err) {
    console.error('Failed to send tip thank-you email:', err)
  }
}

// Every service PAYMENT is the same shape now — a customer-typed amount,
// nothing fixed or non-refundable (see create-product-payment-session) — so
// this no longer branches on pricingMode; that parameter only survives
// because product_payments.pricing_mode is NOT NULL in the DB.
async function sendProductPaymentEmail(email: string, amountCents: number, productTitle: string, pricingMode: string) {
  const resendKey = Deno.env.get('RESEND_API_KEY')
  if (!resendKey) return

  const unsubscribeUrl = await buildUnsubscribeUrl(email)

  const html = `
    <div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; background: #111; padding: 2rem; border: 1px solid #333;">
      ${emailLogoHTML()}
      <h2 style="letter-spacing: 1px; color: #fff; margin: 0 0 0.25rem 0;">Payment Received</h2>
      <p style="color: #888; font-size: 0.8rem; margin: 0 0 1.5rem 0;">${productTitle}</p>
      <table style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="padding: 0.5rem 0 0 0; color: #fff; font-size: 0.95rem; font-weight: bold; border-top: 1px solid #444;">Amount</td>
          <td style="padding: 0.5rem 0 0 0; color: #00ffcc; font-size: 0.95rem; font-weight: bold; text-align: right; border-top: 1px solid #444;">${money(amountCents)}</td>
        </tr>
      </table>
      <p style="margin: 1.5rem 0 0 0; color: #ccc; font-size: 0.8rem; line-height: 1.6;">
        Thanks for the support — we'll follow up by email to sort out the details.
      </p>
      <p style="margin-top: 2rem; color: #666; font-size: 0.75rem;">&mdash; The Invisible Panchos</p>
      <p style="margin-top: 1rem; color: #555; font-size: 0.65rem;"><a href="${unsubscribeUrl}" style="color: #555;">Unsubscribe from our mailing list</a></p>
    </div>
  `

  try {
    await fetchWithTimeout('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Panchos Bodega <downloads@theinvisiblepanchos.com>',
        to: [email],
        subject: 'We got your payment',
        html,
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        }
      })
    })
  } catch (err) {
    console.error('Failed to send product payment email:', err)
  }
}

// A refund/dispute event carries a Charge or PaymentIntent, not the
// original Checkout Session — and none of orders/tips/product_payments
// store a payment_intent id (only stripe_session_id). Stripe supports
// looking a session up by the payment_intent that came from it, which is
// the one reliable link back to whichever of the three tables this
// payment actually landed in (a refund/dispute can hit a cart order, a
// tip, or a service payment alike). Returns which table+row matched, or
// null if none did (e.g. the event arrived before this deploy, or for a
// payment type this store doesn't otherwise track).
async function findPaymentRecordByPaymentIntent(
  supabase: ReturnType<typeof createClient>,
  paymentIntentId: string
): Promise<{ table: 'orders' | 'tips' | 'product_payments'; id: string } | null> {
  const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 })
  const session = sessions.data[0]
  if (!session) return null

  for (const table of ['orders', 'tips', 'product_payments'] as const) {
    const { data } = await supabase.from(table).select('id').eq('stripe_session_id', session.id).maybeSingle()
    if (data) return { table, id: data.id }
  }
  return null
}

serve(async (req) => {
  const signature = req.headers.get('Stripe-Signature')
  const body = await req.text()

  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(
      body,
      signature as string,
      Deno.env.get('STRIPE_WEBHOOK_SECRET') as string,
      undefined,
      cryptoProvider
    )
  } catch (err) {
    // Not a genuine, correctly-signed event from Stripe — reject it.
    return new Response(`Webhook signature verification failed: ${err.message}`, { status: 400 })
  }

  // checkout.session.completed fires the moment the customer finishes the
  // checkout flow, which for a card payment is also the moment it's paid —
  // but for delayed-notification payment methods (some bank debits, buy-
  // now-pay-later), the *session* can complete while payment_status is
  // still 'unpaid', with the actual result arriving later as
  // async_payment_succeeded/async_payment_failed. Fulfilling on
  // "completed" alone, without checking payment_status, would ship/deliver
  // before money has actually arrived if any such method is ever enabled.
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object as Stripe.Checkout.Session

    if (session.payment_status !== 'paid') {
      // Not paid yet — if this ever resolves, Stripe sends
      // async_payment_succeeded (handled above) or async_payment_failed
      // (nothing to do — no order was ever created for this session).
      return new Response(JSON.stringify({ received: true, notYetPaid: true }), { status: 200 })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    // Fetched once regardless of which branch below actually runs (tip vs.
    // purchase are mutually exclusive per event) — blank/missing is a
    // normal, expected state (no admin-set note), not an error.
    const { data: siteSettings } = await supabase
      .from('site_settings')
      .select('purchase_thank_you_message, tip_thank_you_message')
      .eq('id', true)
      .single()

    // Tips short-circuit everything below: there's no product row behind the
    // ad-hoc Stripe product, nothing to fulfill, ship, or decrement. Handled
    // before the line-item loop specifically so decrement_inventory never
    // runs against a tip's throwaway product id.
    if (session.metadata?.tip === 'true') {
      try {
        const amountCents = session.amount_total ?? 0
        const email = session.customer_details?.email || null
        const tipperName = session.metadata.tip_name || session.customer_details?.name || null

        // stripe_session_id is unique — a resent event just no-ops instead of
        // double-recording the tip or sending a second thank-you.
        const { error: insertError } = await supabase.from('tips').insert({
          stripe_session_id: session.id,
          amount_cents: amountCents,
          email,
          name: tipperName,
          message: session.metadata.tip_message || null,
        })

        if (insertError) {
          if (insertError.code === '23505') {
            return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 })
          }
          throw insertError
        }

        if (email) {
          await sendTipThankYouEmail(email, amountCents, tipperName, siteSettings?.tip_thank_you_message)
          await addContactToAudience(email)
          // A tipper is its own segment, distinct from Buyers — someone who
          // gave money with no product, no download, and nothing shipped is
          // a strong fan signal on its own, not a lesser version of a
          // purchase. Deliberately not deduped against Buyers: someone who
          // both tips and buys ends up in both audiences.
          await addContactToAudience(email, 'RESEND_TIPPERS_AUDIENCE_ID')
        }
      } catch (err) {
        console.error('Failed to record tip for session', session.id, err)
        // Genuine failure (not the 23505 case above, which already
        // returned) — ask Stripe to retry rather than silently telling it
        // this tip was recorded when it wasn't (AUDIT.md Pass 1 CRITICAL).
        // Safe to retry: the insert is guarded by tips' own unique
        // constraint on stripe_session_id, so a retry either succeeds for
        // real or cleanly re-hits the 23505 branch above.
        return new Response(JSON.stringify({ received: false, error: 'tip recording failed' }), { status: 500 })
      }

      return new Response(JSON.stringify({ received: true }), { status: 200 })
    }

    // Reserve and a service's Offer Based both land here — same "no real
    // product row behind this session, nothing to fulfill/ship/decrement"
    // reasoning as the tip branch above, just for a different ad-hoc
    // session shape (see create-product-payment-session).
    if (session.metadata?.productPayment === 'true') {
      try {
        const amountCents = session.amount_total ?? 0
        const email = session.customer_details?.email || null
        const name = session.customer_details?.name || null
        const productTitle = session.metadata.productTitle || null
        const pricingMode = session.metadata.pricingMode || 'offer_based'

        const { error: insertError } = await supabase.from('product_payments').insert({
          stripe_session_id: session.id,
          product_id: session.metadata.productId || null,
          product_title: productTitle,
          pricing_mode: pricingMode,
          amount_cents: amountCents,
          email,
          name,
        })

        if (insertError) {
          if (insertError.code === '23505') {
            return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 })
          }
          throw insertError
        }

        if (email) {
          await sendProductPaymentEmail(email, amountCents, productTitle || 'Custom Service', pricingMode)
          await addContactToAudience(email)
          // Real revenue, same as any other purchase — lands in Buyers too.
          await addContactToAudience(email, 'RESEND_BUYERS_AUDIENCE_ID')
        }
      } catch (err) {
        console.error('Failed to record product payment for session', session.id, err)
        // Same reasoning as the tip branch above (AUDIT.md Pass 1
        // CRITICAL) — a genuine failure here is safe to let Stripe retry,
        // guarded by product_payments' own unique constraint.
        return new Response(JSON.stringify({ received: false, error: 'product payment recording failed' }), { status: 500 })
      }

      return new Response(JSON.stringify({ received: true }), { status: 200 })
    }

    // Idempotency gate for everything below (AUDIT.md Pass 1 CRITICAL /
    // Pass 4 HIGH): Stripe can and does redeliver the same event, and the
    // tip/productPayment branches above only ever protected their own
    // tables. This general-purchase branch previously had no gate at all in
    // front of the inventory decrement, and only a racy check-then-insert
    // in front of `orders` — which also never protected a static Payment
    // Link purchase, since that path never gets an `orders` row regardless.
    // One atomic insert into a dedicated ledger, done first, covers both
    // shapes: a losing/duplicate delivery gets a clean unique-constraint
    // violation here and returns immediately, before decrementing anything
    // or sending an email a second time.
    //
    // isRetryRecovery (AUDIT.md Pass 1 CRITICAL — "any failure while
    // writing the order is swallowed, and the webhook always returns
    // 200"): the order-write block below now returns 500 on a genuine
    // failure instead of swallowing it, so Stripe retries the event. But a
    // naive retry would just land back here, hit this same 23505, and
    // return 200 without ever writing the order — the ledger row already
    // exists from the failed first attempt. So a duplicate ledger hit for
    // a cart-order session (one with item_count) checks whether a matching
    // `orders` row actually got written; if not, this is that recovery
    // case — skip decrementing inventory again (already done on the first
    // attempt, and decrement_inventory has no idempotency key of its own)
    // but still retry writing the order.
    let isRetryRecovery = false

    const { error: ledgerError } = await supabase
      .from('processed_webhook_sessions')
      .insert({ stripe_session_id: session.id })

    if (ledgerError) {
      if (ledgerError.code !== '23505') {
        // A genuine failure to record this delivery, not a duplicate — ask
        // Stripe to retry rather than silently treating an unrecorded session
        // as handled. Nothing below has run yet, so retrying is safe.
        console.error('Failed to record processed session', session.id, ledgerError)
        return new Response(JSON.stringify({ received: false, error: 'ledger write failed' }), { status: 500 })
      }

      if (session.metadata?.item_count) {
        const { data: existingOrder } = await supabase
          .from('orders')
          .select('id')
          .eq('stripe_session_id', session.id)
          .maybeSingle()

        if (existingOrder) {
          return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 })
        }
        isRetryRecovery = true
      } else {
        // No `orders` row is ever written for a static Payment Link
        // session, so there's nothing to recover here — this is a plain
        // duplicate delivery.
        return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 })
      }
    }

    const lineRows: { title: string; quantity: number; amount: number; image?: string | null }[] = []
    const downloadBlocks: { title: string; files: { name: string; url: string }[] }[] = []
    // Populated when decrement_inventory reports 0 decremented for a
    // tracked-inventory line — the buyer already paid, but stock was
    // exhausted by another order in the gap between this session being
    // created and payment clearing (see AUDIT.md Pass 4; a full fix needs a
    // stock-reservation system, which this isn't). Recorded on the order
    // below so the admin actually sees it instead of it only reaching a log
    // line nothing reads.
    const oversoldTitles: string[] = []

    try {
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
        expand: ['data.price.product']
      })

      for (const item of lineItems.data) {
        // @ts-ignore - expanded product isn't fully typed
        const product = item.price?.product as { id: string; name?: string; metadata?: Record<string, string> } | undefined
        const quantity = item.quantity ?? 1

        if (!isRetryRecovery && product?.id) {
          const { data: decremented, error: decrementError } = await supabase.rpc('decrement_inventory', {
            p_stripe_product_id: product.id,
            p_quantity: quantity
          })
          if (decrementError) {
            console.error(`decrement_inventory failed for ${product.id} on session ${session.id}:`, decrementError)
          } else if (decremented === 0) {
            console.error(`Oversold: ${product?.name || product.id} on session ${session.id} — no tracked stock left.`)
            oversoldTitles.push(product?.name || product.id)
          }
        }

        // The product's main photo for the confirmation email. A failed lookup
        // just means no photo — it must never get in the way of the receipt.
        let image: string | null = null
        if (product?.id) {
          try {
            const { data: photoRow } = await supabase.from('products').select('cover_art_url').eq('stripe_product_id', product.id).maybeSingle()
            image = photoRow?.cover_art_url ?? null
          } catch (err) {
            console.error('Failed to look up product photo for', product.id, err)
          }
        }
        // amount_subtotal = before tax. amount_total includes this line's tax, which
        // the receipt already lists on its own Tax row, so using it double-counted tax.
        lineRows.push({ title: product?.name || 'Item', quantity, amount: item.amount_subtotal ?? item.amount_total ?? 0, image })

        for (const source of await digitalSources(supabase, product)) {
          const downloadBlock = await buildDownloadBlockForProduct(supabase, source, session.id)
          // A single plus a 2-pack in one cart would otherwise list an album twice.
          if (downloadBlock && !downloadBlocks.some(b => b.title === downloadBlock.title)) downloadBlocks.push(downloadBlock)
        }
      }
    } catch (err) {
      // Log it, but still ack the event — retrying won't fix a data
      // mismatch, and Stripe will keep resending an unacknowledged event.
      console.error('Failed to process line items for session', session.id, err)
    }

    // Only the cart checkout (create-checkout-session) tags its sessions
    // with item_count — a static Payment Link purchase (music, art, the old
    // manual apparel link) has none, and doesn't get an order/label record
    // (a separate, still-open finding — see AUDIT.md Pass 3). The ledger
    // insert above already guarantees this function only ever reaches this
    // point once per session, so there's no longer a need to separately
    // check for an existing order first.
    if (session.metadata?.item_count) {
      try {
        const metadata = session.metadata
        const itemCount = parseInt(metadata.item_count, 10) || 0
        const cartItems = []
        for (let i = 0; i < itemCount; i++) {
          const raw = metadata[`item_${i}`]
          if (raw) cartItems.push(JSON.parse(raw))
        }

        const hasShipping = !!metadata.shipping_street1
        const totalWeightOz = hasShipping
          ? cartItems.reduce((sum: number, it: any) => sum + (it.weightOz || 0) * it.quantity, 0)
          : null

        // CD / cassette part of the order, if any (only set for those, so
        // every other order is written exactly as before).
        const discItems = hasShipping && metadata.disc_items ? JSON.parse(metadata.disc_items) : null

        const { data: order, error: orderError } = await supabase
          .from('orders')
          .insert({
            stripe_session_id: session.id,
            weight_oz: totalWeightOz,
            amount_total_cents: session.amount_total,
            customer_email: session.customer_details?.email || null,
            shipping_name: hasShipping ? metadata.shipping_name || null : null,
            shipping_street1: hasShipping ? metadata.shipping_street1 || null : null,
            shipping_street2: hasShipping ? metadata.shipping_street2 || null : null,
            shipping_city: hasShipping ? metadata.shipping_city || null : null,
            shipping_state: hasShipping ? metadata.shipping_state || null : null,
            shipping_zip: hasShipping ? metadata.shipping_zip || null : null,
            shipping_country: hasShipping ? metadata.shipping_country || null : null,
            shipping_service: hasShipping ? metadata.shipping_service || null : null,
            shipping_rate_id: hasShipping ? metadata.shipping_rate_id || null : null,
            oversold_items: oversoldTitles.length > 0 ? oversoldTitles.join(', ') : null,
            ...(discItems ? { disc_status: 'ready', disc_items: discItems, disc_shipping: metadata.disc_shipping || null } : {})
          })
          .select()
          .single()

        if (orderError) throw orderError

        if (cartItems.length > 0) {
          const { error: itemsError } = await supabase.from('order_items').insert(
            cartItems.map((it: any) => ({
              order_id: order.id,
              product_id: it.id || null,
              product_title: it.title || 'Untitled',
              category: it.category || null,
              size: it.size || null,
              quantity: it.quantity || 1,
              unit_amount_cents: it.unitAmountCents ?? null,
              weight_oz: it.weightOz ?? null,
              printful_sync_variant_id: it.printfulSyncVariantId ?? null
            }))
          )
          if (itemsError) console.error('Failed to insert order items for session', session.id, itemsError)
        }

        // Self-fulfilled (Shippo) and Printful items ship as separate
        // parcels even within the same order, so each gets its own
        // fulfillment call — a self-fulfilled label purchase never blocks
        // on, or is blocked by, Printful order submission.
        const shippingRecipient = {
          name: metadata.shipping_name || '',
          street1: metadata.shipping_street1 || '',
          street2: metadata.shipping_street2 || '',
          city: metadata.shipping_city || '',
          state: metadata.shipping_state || '',
          zip: metadata.shipping_zip || '',
          country: metadata.shipping_country || ''
        }

        if (hasShipping && metadata.shipping_rate_id) {
          await purchaseLabelForOrder(
            supabase,
            order.id,
            metadata.shipping_rate_id,
            Deno.env.get('SHIPPO_API_KEY')
          )
        }

        // disc-sync sends it (or emails the owner to). A failure here is
        // picked up by its hourly run, so it never fails the webhook.
        if (discItems) {
          try {
            const secret = encodeURIComponent(Deno.env.get('PRINTFUL_WEBHOOK_SECRET') ?? '')
            await fetchWithTimeout(`${Deno.env.get('SUPABASE_URL')}/functions/v1/disc-sync?mode=new&s=${secret}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ orderId: order.id }),
            }, 25000)
          } catch (err) {
            console.error('Failed to hand CD order to disc-sync for session', session.id, err)
          }
        }

        const printfulItems = cartItems
          .filter((it: any) => it.printfulSyncVariantId != null)
          .map((it: any) => ({ sync_variant_id: it.printfulSyncVariantId, quantity: it.quantity || 1 }))

        if (printfulItems.length > 0) {
          await submitPrintfulOrder(
            supabase,
            order.id,
            shippingRecipient,
            printfulItems,
            Deno.env.get('PRINTFUL_API_KEY')
          )
        }
      } catch (err) {
        console.error('Failed to create order / purchase label for session', session.id, err)
        // Genuine failure writing the order — return non-2xx so Stripe
        // retries the whole event (AUDIT.md Pass 1 CRITICAL). The retry
        // lands on the isRetryRecovery path above, which skips
        // decrementing inventory again and retries just this block.
        return new Response(JSON.stringify({ received: false, error: 'order write failed' }), { status: 500 })
      }
    }

    await sendNewOrderEmail(session, lineRows)

    if (session.customer_details?.email) {
      const metadata = session.metadata || {}
      const hasShipping = !!metadata.shipping_street1
      await addContactToAudience(session.customer_details.email)
      // Real purchase (not a tip) — also lands them in Buyers specifically,
      // so a future campaign can target people who've actually paid, not
      // the whole undifferentiated list.
      await addContactToAudience(session.customer_details.email, 'RESEND_BUYERS_AUDIENCE_ID')
      await sendOrderConfirmationEmail(session.customer_details.email, {
        lineRows,
        downloadBlocks,
        subtotalCents: session.amount_subtotal ?? null,
        taxCents: session.total_details?.amount_tax ?? null,
        shippingCents: session.total_details?.amount_shipping ?? null,
        totalCents: session.amount_total ?? null,
        shippingAddress: hasShipping ? {
          name: metadata.shipping_name || '',
          street1: metadata.shipping_street1 || '',
          street2: metadata.shipping_street2 || '',
          city: metadata.shipping_city || '',
          state: metadata.shipping_state || '',
          zip: metadata.shipping_zip || '',
          country: metadata.shipping_country || ''
        } : null,
        customMessage: siteSettings?.purchase_thank_you_message,
        // r=1: a later visit must not empty whatever is in the buyer's cart now.
        orderPageUrl: downloadBlocks.length ? `https://bodega.theinvisiblepanchos.com/success.html?session_id=${session.id}&r=1` : null
      })
    }
  }

  // Neither event type was previously handled at all (AUDIT.md Pass 1) — a
  // refund or dispute issued from the Stripe Dashboard had zero effect
  // anywhere in this database. Both need the Dashboard's webhook endpoint
  // to actually be subscribed to these event types, same caveat as every
  // other event type here.
  if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id

    if (paymentIntentId) {
      const supabase = createClient(
        Deno.env.get('SUPABASE_URL') ?? '',
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
      )
      try {
        const match = await findPaymentRecordByPaymentIntent(supabase, paymentIntentId)
        if (match) {
          // Deliberately not auto-restocking inventory or emailing anyone —
          // a refund can be partial, or for reasons unrelated to returning
          // goods, so that decision is left to the admin. This just makes
          // sure they can actually find out it happened.
          await supabase.from(match.table).update({
            refund_status: charge.refunded ? 'refunded' : 'partially_refunded',
            refunded_amount_cents: charge.amount_refunded,
          }).eq('id', match.id)
        } else {
          console.error('charge.refunded: no matching order/tip/product_payment for payment_intent', paymentIntentId)
        }
      } catch (err) {
        console.error('Failed to process refund for payment_intent', paymentIntentId, err)
      }
    }

    return new Response(JSON.stringify({ received: true }), { status: 200 })
  }

  if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
    const dispute = event.data.object as Stripe.Dispute
    const paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id

    if (paymentIntentId) {
      const supabase = createClient(
        Deno.env.get('SUPABASE_URL') ?? '',
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
      )
      try {
        const match = await findPaymentRecordByPaymentIntent(supabase, paymentIntentId)
        if (match) {
          await supabase.from(match.table).update({ dispute_status: dispute.status }).eq('id', match.id)
        } else {
          console.error('charge.dispute: no matching order/tip/product_payment for payment_intent', paymentIntentId)
        }
      } catch (err) {
        console.error('Failed to process dispute for payment_intent', paymentIntentId, err)
      }
    }

    return new Response(JSON.stringify({ received: true }), { status: 200 })
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
})
