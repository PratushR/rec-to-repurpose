// Run: node --test test/
const { test } = require('node:test')
const assert = require('node:assert')
const { createRules } = require('../lib/rules.js')

/** Plays a call second by second. at(second) says who holds the microphone and whether the call's camera is on. */
function play(rules, from, to, at) {
  const seen = []
  for (let s = from; s <= to; s++) {
    const { mic = true, cam = true } = at(s)
    for (const a of rules.tick(s * 1000 + 1_000_000, mic ? ['Zoom.exe'] : [], cam)) seen.push(`${s} ${a.do}${a.do === 'cut' ? ` ${a.from / 1000 - 1000}-${a.to / 1000 - 1000}` : a.until ? ` ended ${a.until / 1000 - 1000}` : ''}`)
  }
  return seen
}

test('a call starts at once and ends a minute after the microphone is free', () => {
  assert.deepStrictEqual(play(createRules(), 0, 200, s => ({ mic: s < 100 })), ['0 start', '0 film', '160 unfilm', '160 stop ended 100'])
})
test('a drop of less than a minute stays one recording', () => {
  assert.deepStrictEqual(play(createRules(), 0, 200, s => ({ mic: s < 100 || s > 150 })), ['0 start', '0 film'])
})
test('a voice message is thrown away', () => {
  assert.deepStrictEqual(play(createRules(), 0, 60, s => ({ mic: s < 12, cam: false })), ['0 start', '17 discard'])
})
test('switching microphones in the first seconds loses nothing', () => {
  assert.deepStrictEqual(play(createRules(), 0, 60, s => ({ mic: s < 10 || s > 12 })), ['0 start', '0 film'])
})
test('camera off for less than 2 minutes: filming never stops', () => {
  assert.deepStrictEqual(play(createRules(), 0, 300, s => ({ cam: s < 50 || s > 160 })), ['0 start', '0 film'])
})
test('camera off for longer: stop, cut the wait, film again when it is back', () => {
  assert.deepStrictEqual(play(createRules(), 0, 300, s => ({ cam: s < 50 || s >= 250 })), ['0 start', '0 film', '170 unfilm', '170 cut 50-170', '250 film'])
})
test('joining with the camera off films nothing until it is on', () => {
  assert.deepStrictEqual(play(createRules(), 0, 60, s => ({ cam: s >= 40 })), ['0 start', '40 film'])
})
test('leaving the call with the camera off cuts the end too', () => {
  assert.deepStrictEqual(play(createRules(), 0, 200, s => ({ mic: s < 100, cam: s < 90 })), ['0 start', '0 film', '160 cut 90-160', '160 unfilm', '160 stop ended 100'])
})
test("don't record this one: deleted, and left alone until the next call", () => {
  const rules = createRules()
  play(rules, 0, 10, () => ({}))
  assert.deepStrictEqual(rules.skip(1_010_500).map(a => a.do), ['unfilm', 'discard'])
  assert.deepStrictEqual(play(rules, 11, 20, () => ({})), [])
  assert.deepStrictEqual(play(rules, 21, 30, s => ({ mic: s > 25 })), ['26 start', '26 film'])
})
test('a recording the coach started only ends by hand, and films', () => {
  const rules = createRules()
  assert.deepStrictEqual(rules.record(1_000_000).map(a => a.do), ['start', 'film'])
  assert.deepStrictEqual(play(rules, 1, 500, () => ({ mic: false, cam: false })), [])
  assert.deepStrictEqual(rules.stop(1_501_000).map(a => a.do), ['unfilm', 'stop'])
})
test('paused: nothing starts by itself until the time given', () => {
  const rules = createRules()
  rules.pause(1_030_000)
  assert.deepStrictEqual(play(rules, 0, 40, () => ({})), ['30 start', '30 film'])
})
