// What the server's functions share: who is asking, what may they do, and the database.
// Files starting with _ are not published by Vercel.
import { createPublicKey, verify } from 'node:crypto'

const DAY = 24 * 3600_000
export const LIMIT_S = 60 * 3600       // a month. Both voices of a call are sent, so this is at least 30 hours of calls
const LATE = 3 * DAY                   // a call from the last free day may arrive later: the laptop was closed

export class Refusal extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }) }
}

/** Wraps a function: answers JSON, and turns a Refusal into { error: { code, message } }. Nothing of a call is ever logged. */
export const answer = work => async request => {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  try { return json(200, await work(request)) } catch (e) {
    if (!(e instanceof Refusal)) console.error(e.stack)
    return json(e.status || 500, { error: { code: e.code || 'LATER', message: e instanceof Refusal ? e.message : 'Something went wrong on the server.' } })
  }
}

let keys = {}, keysAt = 0
async function googleKey(kid) {
  // Google changes its keys every few weeks. An unknown one is looked up, at most once a minute.
  if (Date.now() - keysAt > (keys[kid] ? 6 * 3600_000 : 60_000)) {
    const r = await fetch('https://www.googleapis.com/oauth2/v3/certs', { signal: AbortSignal.timeout(10_000) })
    if (!r.ok) throw new Refusal(503, 'LATER', 'Google’s keys can’t be reached.')
    keys = Object.fromEntries((await r.json()).keys.map(k => [k.kid, createPublicKey({ key: k, format: 'jwk' })]))
    keysAt = Date.now()
  }
  return keys[kid]
}

/** The person behind the request, by the pass Google signed for this app. → { id, email } */
export async function whoIs(request) {
  const no = () => new Refusal(401, 'SIGN_IN_AGAIN', 'Please sign in again.')
  const [head, body, signature, more] = (/^Bearer (.+)$/.exec(request.headers.get('authorization') || '')?.[1] || '').split('.')
  let header, claims
  try { [header, claims] = [head, body].map(p => JSON.parse(Buffer.from(p, 'base64url'))) } catch { throw no() }
  if (more !== undefined || header?.alg !== 'RS256' || typeof header.kid !== 'string' || !signature) throw no()
  const key = await googleKey(header.kid)
  if (!key || !verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) throw no()
  const ours = ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) && claims.aud === process.env.GOOGLE_CLIENT_ID
  if (!ours || !(claims.exp * 1000 > Date.now()) || !claims.sub || !claims.email || claims.email_verified !== true) throw no()
  return { id: claims.sub, email: claims.email }
}

/** Calls a function in the database. */
export async function db(name, args) {
  const key = process.env.SUPABASE_SECRET_KEY
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(15_000),
  })
  if (!r.ok) throw new Error(`database ${name}: ${r.status} ${(await r.text()).slice(0, 300)}`)
  return r.json()
}

/** Notes a visit and gives back the account. `call`: there was a recorded call, so the free days begin if they haven't. */
export const visit = ({ id, email }, call) => db('visit', { p_id: id, p_email: email, p_call: call })

export const mayTranscribe = (a, now = Date.now()) => Math.max(Date.parse(a.trialEnds) || 0, Date.parse(a.paidUntil) || 0) + LATE > now
