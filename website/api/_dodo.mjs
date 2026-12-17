// Dodo Payments, the seller of record. The only file that talks to Dodo. There is no webhook: the app asks for the account
// every few hours and right after paying, and then the server reads the plan from Dodo as it stands.
// DODO_MODE: test (only DODO_TESTERS can pay, with Dodo's test cards) · live · anything else = paying isn't open yet.
// Live has settings of its own: DODO_LIVE_API_KEY, DODO_LIVE_PRODUCT_MONTHLY, DODO_LIVE_PRODUCT_YEARLY.
import { Refusal } from './_lib.mjs'

const DAY = 24 * 3600_000
const GRACE = 3 * DAY            // a renewal that is on its way: some banks take 48 hours
const FAILED = 7 * DAY           // recording goes on this long after a payment that didn't go through (Pratush, 2026-12-17)
const env = process.env
const live = () => env.DODO_MODE === 'live'
const setting = name => env[`DODO_${live() ? 'LIVE_' : ''}${name}`]
export const canPay = email => live() || (env.DODO_MODE === 'test' && (env.DODO_TESTERS || '').toLowerCase().split(/[ ,]+/).includes(email.toLowerCase()))
const products = () => ({ monthly: setting('PRODUCT_MONTHLY'), yearly: setting('PRODUCT_YEARLY') })

async function dodo(method, path, body) {
  const r = await fetch(`https://${live() ? 'live' : 'test'}.dodopayments.com${path}`, {
    method, headers: { authorization: `Bearer ${setting('API_KEY')}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`Dodo ${method} ${path.split('?')[0]}: ${r.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : {}
}
const patch = async (id, change) => {
  const key = env.SUPABASE_SECRET_KEY
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/accounts?google_id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(change), signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`database accounts: ${r.status} ${(await r.text()).slice(0, 300)}`)
}

/**
 * Dodo's list of somebody's subscriptions → { plan, subscription, until, renews, state }, or null when there is none that was paid for.
 * before: { state, until } as last read. Only this app's two products count, and only those bought for this account.
 */
export function planFrom(subscriptions, id, before = {}, now = Date.now()) {
  const names = Object.fromEntries(Object.entries(products()).map(([plan, p]) => [p, plan]))
  const all = subscriptions.filter(s => names[s.product_id] && s.metadata?.google_id === id).map(s => {
    const renews = Date.parse(s.next_billing_date), plan = names[s.product_id], subscription = s.subscription_id
    if (s.status === 'active') return s.cancel_at_next_billing_date ? { plan, subscription, until: renews, renews, state: 'ending' } : { plan, subscription, until: renews + GRACE, renews, state: 'active' }
    if (s.status === 'on_hold' || s.status === 'past_due') {
      // For some banks Dodo moves the dates a period ahead before the money is there. Then the unpaid day is the earlier one.
      const due = renews > now ? Date.parse(s.previous_billing_date) : renews
      return { plan, subscription, until: due + FAILED, renews: due, state: 'failed' }
    }
    // Cancelled on the spot: the days already paid for stay. Not those of a period that was never paid.
    if (s.status === 'cancelled') return { plan, subscription, until: ['failed', 'cancelled'].includes(before.state) && before.until ? Math.min(before.until, renews) : renews, renews, state: 'cancelled' }
    return null                     // pending, failed, expired: never paid, or long over
  }).filter(s => s && Number.isFinite(s.until))
  // A new plan beside an old one that ended: the one that lasts longest. One that still runs goes before a cancelled one.
  const rank = s => (s.state === 'cancelled' ? 0 : 1e15) + s.until
  return all.sort((a, b) => rank(b) - rank(a))[0] || null
}

/** Reads the plan from Dodo and keeps it. Returns the account with it. */
export async function readPlan(person, account) {
  if (!account.customer || !setting('API_KEY')) return account
  const { items = [] } = await dodo('GET', `/subscriptions?customer_id=${encodeURIComponent(account.customer)}&page_size=100`)
  const iso = t => new Date(t).toISOString()
  const p = planFrom(items, person.id, { state: account.state, until: Date.parse(account.paidUntil) || 0 })
  await patch(person.id, { dodo_read: iso(Date.now()), ...(p ? { plan: p.plan, dodo_until: iso(p.until), dodo_renews: iso(p.renews), dodo_state: p.state } : {}) })
  return p ? { ...account, subscription: p.subscription, plan: p.plan, paidUntil: iso(Math.max(p.until, account.state ? 0 : Date.parse(account.paidUntil) || 0)), renews: iso(p.renews), state: p.state } : account
}

/** The address of Dodo's payment page. Paying during the free days takes the card now and the money when they end. */
export async function checkout(person, account, plan) {
  const product = products()[plan]
  if (!product) throw new Refusal(400, 'REFUSED', 'Choose monthly or yearly.')
  let customer = account.customer
  if (!customer) {
    customer = (await dodo('POST', '/customers', { email: person.email, name: person.email.split('@')[0], metadata: { google_id: person.id, app: 'rec-to-repurpose' } })).customer_id
    await patch(person.id, { dodo_customer: customer })
  }
  // Days that are free or already paid for are not charged again.
  const until = Math.max(Date.parse(account.trialEnds) || 0, account.state === 'cancelled' ? Date.parse(account.paidUntil) : 0)
  const left = until ? Math.ceil((until - Date.now()) / DAY) : account.state ? 0 : 7
  const { checkout_url: url } = await dodo('POST', '/checkouts', {
    product_cart: [{ product_id: product, quantity: 1 }], customer: { customer_id: customer }, metadata: { google_id: person.id },
    return_url: 'https://contentforcoach.com/paid', subscription_data: { trial_period_days: Math.max(0, left) },
    minimal_address: true, feature_flags: { allow_currency_selection: false },
    billing_currency: 'USD',            // everywhere, India too (Pratush, 2026-12-17). Left out, Dodo charges €, £, ₹… at the day's rate plus a fee
  })
  if (!url) throw new Error('Dodo gave no payment page')
  return url
}

/** Dodo's page for a new card. When a payment had failed, Dodo takes the money from the new card and the plan goes on. */
export async function newCard(account) {
  return (await dodo('POST', `/subscriptions/${encodeURIComponent(running(account))}/update-payment-method`, { type: 'new', return_url: 'https://contentforcoach.com/paid' })).payment_link
}

/** Stops the plan at the end of the days that are paid, or takes that back. Nothing is charged or refunded by it. */
export async function stopAtEnd(person, account, stop) {
  await dodo('PATCH', `/subscriptions/${encodeURIComponent(running(account))}`, { cancel_at_next_billing_date: stop })
  return readPlan(person, account)
}

function running(account) {
  if (!account.subscription || account.state === 'cancelled') throw new Refusal(404, 'NO_PLAN', 'There is no running plan.')
  return account.subscription
}
