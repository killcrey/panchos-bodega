import { createClient } from 'npm:@supabase/supabase-js@2'

// Storage + customer lookup for the main site's /layers-uplink page. The main
// site (Netlify) calls this; nothing in a browser ever does.
//
// Every request carries   x-uplink-auth: <unix-ms>.<hmac-sha256-hex of "<unix-ms>.<sha256-hex of the raw body>">
// signed with UPLINK_SHARED_SECRET (the same secret is set on Netlify). The signature is
// tied to the exact request body, so a captured header can't be reused for a different
// action or path. A request older than 2 minutes (or dated in the future), or with a bad
// signature, is refused. verify_jwt is off
// because Netlify is not a Supabase user; the signature is the lock.
//
// POST { action, ... }
//   upload_url  { postId, filename }  -> { path, signedUrl, token }   one-time upload link, file goes to audio-vault/uplink/<postId>/
//   sign        { path, download? }   -> { url }                      1-hour link; `download` sets the saved file name
//   delete      { paths: [...] }      -> { removed }                  only ever touches paths under uplink/
//   customers   { emails: [...] }     -> { customers: [...] }         which of these emails appear in orders
//
// Files live in the private audio-vault bucket under uplink/ only. Anything outside
// that prefix is refused, so this can never reach a product file.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-uplink-auth',
}

const BUCKET = 'audio-vault'
const PREFIX = 'uplink/'
const MAX_AGE_MS = 2 * 60 * 1000
const MAX_FUTURE_MS = 30 * 1000

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

const enc = new TextEncoder()

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(text))
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function authorized(req: Request, rawBody: string): Promise<boolean> {
  const secret = Deno.env.get('UPLINK_SHARED_SECRET') ?? ''
  const header = req.headers.get('x-uplink-auth') ?? ''
  if (!secret || !header.includes('.')) return false
  const [ts, sig] = header.split('.')
  const when = Number(ts)
  const age = Date.now() - when
  if (!when || age > MAX_AGE_MS || age < -MAX_FUTURE_MS) return false
  const expected = await hmacHex(secret, `${when}.${await sha256Hex(rawBody)}`)
  if (sig.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

// uplink/<post id>/<file name>, nothing else.
const safePath = (p: unknown): p is string =>
  typeof p === 'string' && p.startsWith(PREFIX) && !p.includes('..') && /^uplink\/[A-Za-z0-9-]{1,64}\/[A-Za-z0-9._ -]{1,160}$/.test(p)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' })
  const rawBody = await req.text()
  if (!(await authorized(req, rawBody))) return json(401, { error: 'Not authorized' })

  let body: Record<string, unknown>
  try {
    body = JSON.parse(rawBody)
  } catch {
    return json(400, { error: 'Bad JSON' })
  }

  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')

  try {
    switch (body.action) {
      case 'upload_url': {
        const postId = String(body.postId ?? '')
        const filename = String(body.filename ?? '').replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').slice(0, 120)
        if (!/^[A-Za-z0-9-]{1,64}$/.test(postId) || !filename) return json(400, { error: 'Bad post or file name' })
        const path = `${PREFIX}${postId}/${filename}`
        const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true })
        if (error || !data) return json(502, { error: error?.message ?? 'Could not make an upload link' })
        return json(200, { path, signedUrl: data.signedUrl, token: data.token })
      }

      case 'sign': {
        if (!safePath(body.path)) return json(400, { error: 'Bad path' })
        const download = typeof body.download === 'string' && body.download ? body.download.slice(0, 160) : undefined
        const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(body.path, 3600, download ? { download } : undefined)
        if (error || !data) return json(404, { error: 'File not found' })
        return json(200, { url: data.signedUrl })
      }

      case 'delete': {
        const paths = Array.isArray(body.paths) ? body.paths.filter(safePath) : []
        if (!paths.length) return json(200, { removed: 0 })
        const { error } = await supabase.storage.from(BUCKET).remove(paths)
        if (error) return json(502, { error: error.message })
        return json(200, { removed: paths.length })
      }

      case 'customers': {
        // Case-insensitive on purpose (orders keep the email as the customer typed it), so this scans one column rather than using .in(); capped input.
        const wanted = new Set((Array.isArray(body.emails) ? body.emails : []).slice(0, 100).map((e) => String(e).trim().toLowerCase()).filter(Boolean))
        if (!wanted.size) return json(200, { customers: [] })
        const { data, error } = await supabase.from('orders').select('customer_email').not('customer_email', 'is', null).limit(20000)
        if (error) return json(502, { error: error.message })
        const found = new Set<string>()
        for (const row of data ?? []) {
          const e = String(row.customer_email).trim().toLowerCase()
          if (wanted.has(e)) found.add(e)
        }
        return json(200, { customers: [...found] })
      }

      default:
        return json(400, { error: 'Unknown action' })
    }
  } catch (err) {
    console.error('uplink-storage failed:', err)
    return json(500, { error: 'Something went wrong' })
  }
})
