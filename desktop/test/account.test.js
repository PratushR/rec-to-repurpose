const { test } = require('node:test')
const assert = require('node:assert')
const { createAccount, createMissed, planOf, DAY } = require('../lib/account.js')

const NOW = Date.parse('2026-12-17T12:00:00Z'), at = days => new Date(NOW + days * DAY).toISOString()
const saved = (change = {}) => ({ email: 'a@b.c', trialEnds: null, plan: null, paidUntil: null, usedSeconds: 0, limitSeconds: 100, checkedAt: NOW, ...change })
const short = (change, now = NOW) => { const p = planOf(change && saved(change), now); return [p.kind, p.may, p.daysLeft].filter(x => x !== undefined) }

test('what an account may do', () => {
  assert.deepStrictEqual(short(null), ['signedOut', false])
  assert.deepStrictEqual(short({}), ['before', true])
  assert.deepStrictEqual(short({ trialEnds: at(7) }), ['trial', true, 7])
  assert.deepStrictEqual(short({ trialEnds: at(0.2) }), ['trial', true, 1])
  assert.deepStrictEqual(short({ trialEnds: at(-0.01) }), ['ended', false])
  assert.deepStrictEqual(short({ trialEnds: at(-5), plan: 'monthly', paidUntil: at(3) }), ['paid', true])
  assert.deepStrictEqual(short({ trialEnds: at(3), plan: 'monthly', paidUntil: at(-1) }), ['trial', true, 3])
  assert.deepStrictEqual(short({ paidUntil: at(-1) }), ['ended', false])
})
test('without internet the last answer counts for 14 days, but never past the end of the free days', () => {
  assert.deepStrictEqual(short({ plan: 'yearly', paidUntil: at(300) }, NOW + 13 * DAY), ['paid', true])
  assert.deepStrictEqual(short({ plan: 'yearly', paidUntil: at(300) }, NOW + 15 * DAY), ['unchecked', false])
  assert.deepStrictEqual(short({ trialEnds: at(7) }, NOW + 8 * DAY), ['ended', false])
})
test('a paid plan keeps what Dodo said for the screens', () => {
  const p = planOf(saved({ plan: 'yearly', paidUntil: at(6), renews: at(-1), state: 'failed', canPay: true }), NOW)
  assert.deepStrictEqual([p.kind, p.may, p.state, p.renews, p.canPay], ['paid', true, 'failed', NOW - DAY, true])
})
test('hours', () => {
  assert.strictEqual(planOf(saved({ usedSeconds: 99 }), NOW).hoursUsed, false)
  assert.strictEqual(planOf(saved({ usedSeconds: 100 }), NOW).hoursUsed, true)
})
test('the first call is told to the server, also when that only works later', async () => {
  let kept = saved(), offline = true
  const asked = []
  const a = createAccount({ now: () => NOW, load: () => kept, save: s => { kept = s }, ask: async b => { asked.push(b.call); if (offline) throw new Error('offline'); const { checkedAt, callAt, ...answer } = saved({ trialEnds: b.call ? at(7) : kept.trialEnds }); return answer } })
  a.called()
  await assert.rejects(a.check())
  assert.strictEqual(a.plan.kind, 'before')
  offline = false
  await Promise.all([a.check(), a.check()])
  assert.deepStrictEqual([a.plan.kind, kept.callAt], ['trial', undefined])
  a.called(); await a.check()
  assert.deepStrictEqual(asked, [true, true, false])
})
test('a call that ends while the server is being asked is not forgotten', async () => {
  let kept = saved()
  const a = createAccount({ now: () => NOW, load: () => kept, save: s => { kept = s }, ask: async () => { a.called(); const { checkedAt, callAt, ...answer } = saved(); return answer } })
  await a.check()
  assert.strictEqual(kept.callAt, NOW)
})
test('a call that is not recorded is said once, and a voice message never', () => {
  const m = createMissed(), said = []
  for (let s = 1; s <= 400; s++) if (m.tick(s * 1000, (s < 11 || (s > 100 && s < 200 && s !== 150) || s > 290) ? ['zoom.exe'] : [])) said.push(s)
  assert.deepStrictEqual(said, [131, 321])
})
