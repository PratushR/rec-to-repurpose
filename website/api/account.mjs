// POST { call, fresh } → the account: { email, trialEnds, plan, paidUntil, state, renews, canPay, usedSeconds, limitSeconds }
// call: a call was recorded, so the free days begin. fresh: somebody is paying or cancelling right now, so ask Dodo at once.
import { answer, LIMIT_S, visit, whoIs } from './_lib.mjs'
import { canPay, readPlan } from './_dodo.mjs'

export const POST = answer(async request => {
  const person = await whoIs(request)
  const { call, fresh } = await request.json().catch(() => ({}))
  let account = await visit(person, call === true)
  const old = Date.now() - (Date.parse(account.read) || 0)
  if (account.customer && (old > 5 * 3600_000 || (fresh === true && old > 3000))) {
    // Dodo not answering must not stop anybody's recording: what was read last still counts.
    account = await readPlan(person, account).catch(e => { console.error(e.message); return account })
  }
  const { customer, read, ...rest } = account
  return { ...rest, canPay: canPay(person.email), limitSeconds: LIMIT_S }
})
