import { createClient } from 'npm:@supabase/supabase-js@2'

// Storage + customer lookup for the main site's /layers-uplink page. The main
// site (Netlify) calls this; nothing in a browser ever does.
//
// Every request carries   x-uplink-auth: <unix-ms>.<hmac-sha256-hex of the unix-ms>
// signed with UPLINK_SHARED_SECRET (the same secret is set on Netlify). A request
// older than 5 minutes, or with a bad signature, is refused. verify_jwt is off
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
const MAX_AGE_MS = 5 * 60 * 1000

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

const enc = new TextEncoder()

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function authorized(req: Request): Promise<boolean> {
  const secret = Deno.env.get('UPLINK_SHARED_SECRET') ?? ''
  const header = req.headers.get('x-uplink-auth') ?? ''
  if (!secret || !header.includes('.')) return false
  const [ts, sig] = header.split('.')
  const when = Number(ts)
  if (!when || Math.abs(Date.now() - when) > MAX_AGE_MS) return false
  const expected = await hmacHex(secret, String(when))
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
  if (!(await authorized(req))) return json(401, { error: 'Not authorized' })

  let body: Record<string, unknown>
  try {
    body = await req.json()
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
        const wanted = new Set((Array.isArray(body.emails) ? body.emails : []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))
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
