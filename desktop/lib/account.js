// The coach's account on my server: free days, plan, hours. The server decides; this keeps its last answer, so the app
// goes on recording when there is no internet.
const { MIN_CALL, CALL_OVER } = require('./rules.js')

const DAY = 24 * 3600_000
const TRUST = 14 * DAY          // how long the last answer counts without a new one

/** What the saved answer means right now. `may` = record calls. */
function planOf(saved, now = Date.now()) {
  if (!saved) return { kind: 'signedOut', may: false }
  const trial = Date.parse(saved.trialEnds) || 0, paid = Date.parse(saved.paidUntil) || 0
  const about = { plan: saved.plan, trialEnds: trial, paidUntil: paid, state: saved.state || '', renews: Date.parse(saved.renews) || 0, canPay: !!saved.canPay, hoursUsed: saved.usedSeconds >= saved.limitSeconds }
  const kind = paid > now ? 'paid' : !trial && !paid ? 'before' : trial > now ? 'trial' : 'ended'
  if (kind === 'ended') return { ...about, kind, may: false }
  if (now - saved.checkedAt > TRUST) return { ...about, kind: 'unchecked', may: false }
  return { ...about, kind, may: true, ...(kind === 'trial' && { daysLeft: Math.ceil((trial - now) / DAY) }) }
}

/**
 * ask(body) → the server's answer, with the coach's pass. check({ fresh: true }): somebody is paying right now. load() and save(what) keep { ...answer, checkedAt, callAt }.
 * callAt: a first call was recorded and the server doesn't know yet.
 */
function createAccount({ ask, load, save, now = Date.now }) {
  let running = null
  async function check({ fresh = false } = {}) {
    const before = load()
    const answer = await ask({ call: !!before?.callAt, fresh })
    // A call that was recorded while we asked is still to be told.
    const told = load()?.callAt === before?.callAt
    save({ ...answer, checkedAt: now(), ...(!told && { callAt: load().callAt }) })
  }
  return {
    get plan() { return planOf(load(), now()) },
    /** Asks the server. Two at once become one. */
    check(how) { return running ??= check(how).finally(() => { running = null }) },
    /** A real call was kept: the free days begin. */
    called() { const s = load(); if (s && !s.trialEnds && !s.paidUntil) save({ ...s, callAt: now() }) },
  }
}

/**
 * When to say "this call isn't being recorded": once a call, after 30 seconds, so that a voice message isn't one.
 * tick(now, apps) → true in that moment. A call is over when the microphone was free for a minute.
 */
function createMissed() {
  let since = 0, free = 0, told = false
  return {
    tick(now, apps) {
      if (!apps.length) {
        if (since) free ||= now
        if (free && now - free >= CALL_OVER) since = free = 0, told = false
        return false
      }
      free = 0
      since ||= now
      if (told || now - since < MIN_CALL) return false
      return told = true
    },
  }
}

module.exports = { createAccount, createMissed, planOf, DAY }
