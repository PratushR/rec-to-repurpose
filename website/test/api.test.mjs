// node --env-file=.env --test website/test/api.test.mjs      (from the project folder)
// Google's keys and Gemini are stand-ins. The database is the real one, with two made-up people who are removed afterwards.
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'

const google = generateKeyPairSync('rsa', { modulusLength: 2048 }), thief = generateKeyPairSync('rsa', { modulusLength: 2048 })
const real = globalThis.fetch
let gemini = () => Response.json({ status: 'completed', steps: [] }), asked = []
globalThis.fetch = async (url, o) => {
  if (String(url).includes('oauth2/v3/certs')) return Response.json({ keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] })
  if (String(url).includes('generativelanguage')) { asked.push(o); return gemini() }
  if (/dodopayments\.com/.test(url)) return dodo(new URL(url), o)
  return real(url, o)
}
let dodo = () => { throw new Error('Dodo was asked') }
Object.assign(process.env, { DODO_MODE: 'live', DODO_LIVE_API_KEY: 'k', DODO_LIVE_PRODUCT_MONTHLY: 'pm', DODO_LIVE_PRODUCT_YEARLY: 'py', DODO_API_KEY: 'k', DODO_PRODUCT_MONTHLY: 'pm', DODO_PRODUCT_YEARLY: 'py' })
const account = await import('../api/account.mjs'), transcribe = await import('../api/transcribe.mjs')
const lib = await import('../api/_lib.mjs'), plan = await import('../api/plan.mjs'), { planFrom, canPay } = await import('../api/_dodo.mjs')

const people = []
const newPerson = () => { const id = `test-${randomUUID()}`; people.push(id); return id }
const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url')
function pass(sub, change = {}, { header = {}, key = google.privateKey } = {}) {
  const text = `${b64({ alg: 'RS256', kid: 'k1', ...header })}.${b64({ iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, sub, email: `${sub}@example.com`, email_verified: true, exp: Date.now() / 1000 + 3600, ...change })}`
  return `${text}.${createSign('RSA-SHA256').update(text).sign(key, 'base64url')}`
}
const ask = async (fn, token, body, query = '') => {
  const r = await fn.POST(new Request(`https://x/api${query}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body }))
  return { status: r.status, body: await r.json() }
}
const table = (path, method, body, key = process.env.SUPABASE_SECRET_KEY) => real(`${process.env.SUPABASE_URL}/rest/v1/${path}`, { method, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
const sound = seconds => Buffer.alloc(seconds * 4000, 1)
after(async () => { for (const id of people) await table(`accounts?google_id=eq.${id}`, 'DELETE') })

test('only a pass that Google signed for this app gets in', async () => {
  const me = newPerson()
  const bad = { none: '', rubbish: 'a.b.c', 'wrong key': pass(me, {}, { key: thief.privateKey }), 'no signature': pass(me).replace(/[^.]+$/, ''), 'alg none': pass(me, {}, { header: { alg: 'none' } }),
    'unknown key': pass(me, {}, { header: { kid: 'k2' } }), 'another app': pass(me, { aud: 'another' }), 'another issuer': pass(me, { iss: 'https://evil.example' }),
    old: pass(me, { exp: Date.now() / 1000 - 1 }), 'no end': pass(me, { exp: undefined }), 'email not checked': pass(me, { email_verified: false }) }
  for (const [name, token] of Object.entries(bad)) {
    for (const fn of [account, transcribe, plan]) assert.deepEqual([(await ask(fn, token, '{}')).status, name], [401, name])
  }
  const [h, , s] = pass(me).split('.')
  assert.equal((await ask(account, `${h}.${b64({ sub: 'other', aud: process.env.GOOGLE_CLIENT_ID })}.${s}`, '{}')).status, 401)
  assert.equal((await table(`accounts?google_id=eq.${me}`, 'GET').then(r => r.json())).length, 0, 'none of them made an account')
})

test('the free days begin with the first call, once', async () => {
  const me = newPerson()
  const first = await ask(account, pass(me), '{}')
  assert.deepEqual(first, { status: 200, body: { email: `${me}@example.com`, trialEnds: null, plan: null, paidUntil: null, state: null, renews: null, canPay: true, usedSeconds: 0, limitSeconds: 216_000 } })
  const { body: { trialEnds } } = await ask(account, pass(me), '{"call":true}')
  assert.ok(Math.abs(Date.parse(trialEnds) - Date.now() - 7 * 864e5) < 60_000)
  assert.equal((await ask(account, pass(me), '{"call":true}')).body.trialEnds, trialEnds)
})

test('transcribing: the answer comes back, the seconds are counted, a failure costs none', async () => {
  const me = newPerson(), used = async () => (await ask(account, pass(me), '{}')).body.usedSeconds
  asked = []
  const r = await ask(transcribe, pass(me), sound(60), '?apart=1')
  assert.deepEqual(r, { status: 200, body: { status: 'completed', steps: [] } })
  const sent = JSON.parse(asked[0].body)
  assert.equal(Buffer.from(sent.input[0].data, 'base64').length, 240_000)
  assert.equal(sent.generation_config.transcription_config.mode.diarization_mode, 'speaker')
  assert.equal(await used(), 60)
  await ask(transcribe, pass(me), sound(10))
  assert.equal(JSON.parse(asked[1].body).generation_config.transcription_config.mode.diarization_mode, undefined)
  for (const [answer, status, code] of [[[429, 'Please retry in 12.5s.'], 503, 'LATER'], [[403, 'key'], 503, 'LATER'], [[400, 'bad'], 422, 'REFUSED']]) {
    gemini = () => Response.json({ error: { message: answer[1] } }, { status: answer[0] })
    const f = await ask(transcribe, pass(me), sound(60))
    assert.deepEqual([f.status, f.body.error.code], [status, code])
    if (answer[0] === 429) assert.match(f.body.error.message, /retry in 12\.5s/)
  }
  gemini = () => { throw new TypeError('network') }
  assert.equal((await ask(transcribe, pass(me), sound(60))).body.error.code, 'LATER')
  gemini = () => Response.json({ status: 'completed' })
  assert.equal(await used(), 70)
  assert.equal((await ask(transcribe, pass(me), sound(931))).status, 413)
})

test('the monthly limit holds, also for many requests at once', async () => {
  const me = newPerson()
  await ask(account, pass(me), '{"call":true}')
  await lib.db('use_seconds', { p_id: me, p_seconds: 216_000 - 100, p_limit: 216_000 })
  const all = await Promise.all(Array.from({ length: 6 }, () => ask(transcribe, pass(me), sound(40))))
  assert.deepEqual(all.map(r => r.body.error?.code || 'ok').sort(), ['HOURS_USED', 'HOURS_USED', 'HOURS_USED', 'HOURS_USED', 'ok', 'ok'])
})

test('after the free days: 3 days for late calls, then no more; paying opens it again', async () => {
  const me = newPerson(), set = change => table(`accounts?google_id=eq.${me}`, 'PATCH', change), ago = d => new Date(Date.now() - d * 864e5).toISOString()
  await ask(account, pass(me), '{"call":true}')
  await set({ trial_ends: ago(2) }); assert.equal((await ask(transcribe, pass(me), sound(1))).status, 200)
  await set({ trial_ends: ago(4) }); assert.equal((await ask(transcribe, pass(me), sound(1))).body.error.code, 'PLAN_ENDED')
  await set({ plan: 'monthly', paid_until: ago(-30) }); assert.equal((await ask(transcribe, pass(me), sound(1))).status, 200)
})

test('the database lets nobody in without the server’s key', { skip: !process.env.SUPABASE_PUBLIC_KEY }, async () => {
  for (const path of ['accounts', 'usage']) assert.ok((await table(path, 'GET', undefined, process.env.SUPABASE_PUBLIC_KEY)).status >= 400)
  assert.ok((await table('rpc/visit', 'POST', { p_id: 'x', p_email: 'x', p_call: true }, process.env.SUPABASE_PUBLIC_KEY)).status >= 400)
})

// ---------- paying ----------
const D = 864e5, NOW = Date.parse('2026-12-17T12:00:00Z'), day = n => new Date(NOW + n * D).toISOString()
const sub = (status, next, more = {}) => ({ product_id: 'pm', status, next_billing_date: day(next), previous_billing_date: day(next - 30), cancel_at_next_billing_date: false, metadata: { google_id: 'me' }, ...more })
const read = (subs, before) => { const p = planFrom([subs].flat(), 'me', before, NOW); return p && [p.plan, p.state, (p.until - NOW) / D, (p.renews - NOW) / D] }

test('what Dodo says → until when calls are recorded', () => {
  assert.deepEqual(read(sub('active', 20)), ['monthly', 'active', 23, 20])
  assert.deepEqual(read(sub('active', 200, { product_id: 'py' })), ['yearly', 'active', 203, 200])
  assert.deepEqual(read(sub('active', 20, { cancel_at_next_billing_date: true })), ['monthly', 'ending', 20, 20])
  assert.deepEqual(read(sub('on_hold', -1)), ['monthly', 'failed', 6, -1])
  assert.deepEqual(read(sub('past_due', 29)), ['monthly', 'failed', 6, -1])                                 // dates already moved ahead
  assert.deepEqual(read(sub('cancelled', 12)), ['monthly', 'cancelled', 12, 12])
  assert.deepEqual(read(sub('cancelled', 29), { state: 'failed', until: NOW + 6 * D }), ['monthly', 'cancelled', 6, 29])   // never paid for that month
  for (const s of ['pending', 'failed', 'expired']) assert.equal(read(sub(s, 20)), null)
  assert.deepEqual(read([sub('cancelled', 25), sub('active', 10, { product_id: 'py' })]), ['yearly', 'active', 13, 10])
  assert.equal(read(sub('active', 20, { product_id: 'other' })), null, 'another product of the same business')
  assert.equal(read(sub('active', 20, { metadata: { google_id: 'other' } })), null, 'somebody else’s')
})

test('who can pay', () => {
  process.env.DODO_TESTERS = 'me@example.com, Two@example.com'
  for (const [mode, email, want] of [['live', 'x@y.z', true], ['test', 'two@example.com', true], ['test', 'x@y.z', false], ['', 'me@example.com', false]]) { process.env.DODO_MODE = mode; assert.equal(canPay(email), want) }
  process.env.DODO_MODE = 'live'
})

test('from the free days to a paid plan, a failed card and a cancelled one', async () => {
  const me = newPerson(), asks = [], soon = n => new Date(Date.now() + n * D).toISOString()
  let subs = []
  dodo = async (url, o) => {
    asks.push([o.method, url.host, url.pathname, o.body && JSON.parse(o.body)])
    if (url.pathname === '/customers') return Response.json({ customer_id: `cus_${me}` })
    if (url.pathname === '/checkouts') return Response.json({ checkout_url: 'https://checkout.dodopayments.com/session/1' })
    if (url.pathname === '/subscriptions') { assert.equal(url.searchParams.get('customer_id'), `cus_${me}`); return Response.json({ items: subs }) }
    if (url.pathname === '/subscriptions/s1/update-payment-method') return Response.json({ payment_link: 'https://checkout.dodopayments.com/card' })
    if (url.pathname === '/subscriptions/s1') { subs[0].cancel_at_next_billing_date = JSON.parse(o.body).cancel_at_next_billing_date; return Response.json({}) }
  }
  await ask(account, pass(me), '{"call":true}')
  assert.equal(asks.length, 0, 'Dodo isn’t asked about somebody who never paid')
  for (const b of ['{"card":true}', '{"stop":true}']) assert.equal((await ask(plan, pass(me), b)).body.error.code, 'NO_PLAN')
  assert.equal((await ask(plan, pass(me), '{"plan":"free"}')).status, 400)
  assert.deepEqual((await ask(plan, pass(me), '{"plan":"yearly"}')).body, { url: 'https://checkout.dodopayments.com/session/1' })
  const [method, host, , sent] = asks.find(a => a[2] === '/checkouts')
  assert.deepEqual([method, host, sent.product_cart[0].product_id, sent.metadata.google_id, sent.subscription_data.trial_period_days], ['POST', 'live.dodopayments.com', 'py', me, 7])
  assert.equal(sent.billing_currency, 'USD')
  assert.equal((await ask(account, pass(me), '{"fresh":true}')).body.state, null, 'opened the page, didn’t pay')

  const mine = (status, next, more) => ({ ...sub(status, 0, more), subscription_id: 's1', product_id: 'py', next_billing_date: soon(next), previous_billing_date: soon(next - 365), metadata: { google_id: me } })
  const fresh = async () => { await new Promise(r => setTimeout(r, 3100)); return (await ask(account, pass(me), '{"fresh":true}')).body }
  subs = [mine('active', 365)]
  let a = await fresh()
  assert.deepEqual([a.plan, a.state, Math.round((Date.parse(a.paidUntil) - Date.now()) / D)], ['yearly', 'active', 368])
  assert.ok(!('customer' in a))
  assert.equal((await ask(plan, pass(me), '{"plan":"monthly"}')).body.error.code, 'HAS_PLAN', 'never a second plan beside a running one')
  assert.deepEqual((await ask(plan, pass(me), '{"stop":true}')).body, { state: 'ending' })
  a = (await ask(account, pass(me), '{}')).body
  assert.deepEqual([a.state, Math.round((Date.parse(a.paidUntil) - Date.now()) / D)], ['ending', 365])
  assert.ok(!('subscription' in a))
  process.env.DODO_MODE = ''
  assert.deepEqual((await ask(plan, pass(me), '{"stop":false}')).body, { state: 'active' }, 'stopping and keeping work even when paying is closed')
  process.env.DODO_MODE = 'live'
  assert.equal((await ask(plan, pass(me), '{"card":true}')).body.url, 'https://checkout.dodopayments.com/card')
  assert.equal(asks.filter(x => x[2] === '/customers').length, 1)
  subs = [mine('on_hold', -1)]
  a = await fresh(); assert.deepEqual([a.state, Math.round((Date.parse(a.paidUntil) - Date.now()) / D)], ['failed', 6])
  dodo = async () => new Response('down', { status: 500 })
  assert.equal((await fresh()).state, 'failed', 'Dodo is down: the last answer stands')
})
