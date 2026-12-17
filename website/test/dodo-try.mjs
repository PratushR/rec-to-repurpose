// node --env-file=.env website/test/dodo-try.mjs      (from the project folder; Dodo's test mode only)
// The real server code, database and Dodo, with a made-up coach who is removed afterwards. Nothing is paid.
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'

Object.assign(process.env, { DODO_MODE: 'test' })
const google = generateKeyPairSync('rsa', { modulusLength: 2048 }), real = globalThis.fetch, seen = []
globalThis.fetch = async (url, o) => {
  if (String(url).includes('oauth2/v3/certs')) return Response.json({ keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k' }] })
  assert.notEqual(new URL(url).hostname, 'live.dodopayments.com', 'never the live account')
  const r = await real(url, o)
  if (String(url).includes('dodopayments')) seen.push(`${o.method} ${new URL(url).pathname} ${r.status}`)
  return r
}
const id = `test-${randomUUID()}`, email = `${id}@example.com`
process.env.DODO_TESTERS = email
const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url')
const text = `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, sub: id, email, email_verified: true, exp: Date.now() / 1000 + 3600 })}`
const pass = `${text}.${createSign('RSA-SHA256').update(text).sign(google.privateKey, 'base64url')}`
const account = await import('../api/account.mjs'), plan = await import('../api/plan.mjs')
const ask = async (fn, body) => { const r = await fn.POST(new Request('https://x', { method: 'POST', headers: { authorization: `Bearer ${pass}` }, body: JSON.stringify(body) })); return [r.status, await r.json()] }
const key = process.env.SUPABASE_SECRET_KEY, headers = { apikey: key, authorization: `Bearer ${key}` }
try {
  console.log('account  ', JSON.stringify(await ask(account, { call: true })))
  for (const which of ['yearly', 'monthly']) {
    const [status, body] = await ask(plan, { plan: which })
    const page = body.url && await real(body.url)
    console.log(which.padEnd(9), status, body.url ? `${new URL(body.url).host}, page ${page.status}` : JSON.stringify(body))
    if (body.url) {
      const session = /(cks_\w+)/.exec(body.url)?.[1]
      const s = session && await real(`https://test.dodopayments.com/checkouts/${session}`, { headers: { authorization: `Bearer ${process.env.DODO_API_KEY}` } }).then(r => r.json())
      console.log('          session:', JSON.stringify(s)?.slice(0, 300))
    }
  }
  for (const b of [{ card: true }, { stop: true }]) console.log(Object.keys(b)[0].padEnd(9), JSON.stringify(await ask(plan, b)), '(no plan yet, so refused)')
  console.log('fresh    ', JSON.stringify(await ask(account, { fresh: true })))
  console.log(seen.join('\n'))
} finally {
  await real(`${process.env.SUPABASE_URL}/rest/v1/accounts?google_id=eq.${id}`, { method: 'DELETE', headers })
}
