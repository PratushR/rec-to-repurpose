// What a coach does with the plan. POST one of:
//   { plan: 'monthly' | 'yearly' } → { url } of the payment page. Refused while a plan runs, so nobody pays twice
//   { card: true }                 → { url } of Dodo's page for a new card
//   { stop: true } · { stop: false } → stops at the end of the paid days · takes that back
// Dodo's own customer page isn't used: it carries the name of the business's main brand, not this app's.
import { answer, Refusal, visit, whoIs } from './_lib.mjs'
import { canPay, checkout, newCard, readPlan, stopAtEnd } from './_dodo.mjs'

export const POST = answer(async request => {
  const person = await whoIs(request)
  const { plan, card, stop } = await request.json().catch(() => ({}))
  if (plan !== undefined && !canPay(person.email)) throw new Refusal(403, 'NOT_OPEN', 'Paying opens soon.')
  const account = await readPlan(person, await visit(person, false))
  if (typeof stop === 'boolean') return { state: (await stopAtEnd(person, account, stop)).state }
  if (plan !== undefined && ['active', 'ending', 'failed'].includes(account.state) && Date.parse(account.paidUntil) > Date.now()) throw new Refusal(409, 'HAS_PLAN', 'You already have a plan.')
  const url = card === true ? await newCard(account) : await checkout(person, account, plan)
  if (!/^https:\/\/([a-z0-9-]+\.)*dodopayments\.com\//.test(url)) throw new Error('an address that is not Dodo’s')
  return { url }
})
