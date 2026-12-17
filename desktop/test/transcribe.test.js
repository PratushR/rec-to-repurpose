// node --test test/transcribe.test.js      No network: `send` is a stand-in that answers in the shape Gemini uses.
const { test } = require('node:test')
const assert = require('node:assert')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { transcribeCall, geminiDirect, throughServer } = require('../lib/transcribe.js')

function callFolder(t, tracks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, '2026-12-14 15.30 Zoom - Weekly call')
  fs.mkdirSync(dir)
  // `on` = when the tone sounds, as an ffmpeg expression of t; silence the rest of the time.
  for (const [name, [seconds, on]] of Object.entries(tracks)) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=f=300:r=16000:d=${seconds}`, '-af', `volume=0:enable='not(${on})'`,
      '-c:a', 'aac', path.join(dir, `${name}.m4a`)])
  }
  return dir
}

/** words: [text, start, end, speaker]. Positions are UTF-8 bytes, times are strings, as Google sends them. */
function reply(words) {
  let text = ''
  const annotations = words.map(([w, start, end, speaker]) => {
    if (text) text += ' '
    const start_index = Buffer.byteLength(text)
    text += w
    return { type: 'word_info', start_index, end_index: Buffer.byteLength(text.replace(/[.,?!]$/, '')), start_offset: `${start}s`, end_offset: `${end}s`, ...(speaker && { speaker }) }
  })
  return { status: 'completed', steps: [{ content: [{ type: 'text', text, annotations }] }] }
}
const say = (sentence, start, speaker) => sentence.split(' ').map((w, i) => [w, +(start + i * 0.3).toFixed(1), +(start + i * 0.3 + 0.2).toFixed(1), speaker])
const isOthers = request => request.generation_config.transcription_config.mode.diarization_mode === 'speaker'
const read = dir => ({ md: fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'), json: JSON.parse(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8')) })
const said = (json, speaker) => json.segments.filter(s => s.speaker === speaker).map(s => s.text).join(' ')

/** Listens to the sound that was really sent: its length, and when each tone starts. */
function heard(request) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', 'pipe:0', '-af', 'silencedetect=noise=-38dB:d=0.5', '-f', 'null', '-'],
    { input: Buffer.from(request.input[0].data, 'base64'), maxBuffer: 1 << 28 }).stderr.toString()
  const [, h, m, s] = [...r.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1)
  const seconds = h * 3600 + m * 60 + Number(s)
  const tones = [...r.matchAll(/silence_end: ([\d.]+)/g)].map(x => Number(x[1])).filter(t => t < seconds - 0.2)
  return { seconds, tones }
}

test('two tracks become one transcript, in the shape other programs read', async t => {
  const dir = callFolder(t, { mic: [20, '1'], others: [20, '1'] })
  const steps = []
  const result = await transcribeCall(dir, {
    coachName: 'Dana',
    onProgress: p => steps.push(`${p.done}/${p.total}`),
    send: async r => (isOthers(r)
      ? reply([...say('Café is fine, thanks.', 4, 'spk:0'), ...say('Me too.', 8, 'spk:1')])
      : reply([...say('How are you?', 1), ...say('Great.', 12)])),
  })
  assert.deepStrictEqual(result, { files: ['transcript.md', 'transcript.json'] })
  assert.deepStrictEqual(steps, ['0/2', '1/2', '2/2'])
  const { md, json } = read(dir)
  assert.deepStrictEqual(Object.keys(json), ['id', 'title', 'duration', 'caption_kind', 'caption_lang', 'source', 'speaker_marker_count', 'segments', 'words', 'fetched_at'])
  assert.deepStrictEqual(json.segments[1], { start: 4, end: 5.1, text: 'Café is fine, thanks.', speaker: 'c0 spk:0' })
  assert.deepStrictEqual(json.words[0], { text: 'How', start: 1, end: 1.2, speaker: 'Dana' })
  assert.strictEqual(json.speaker_marker_count, 4)
  assert.strictEqual(md, '# Zoom - Weekly call\n\n2026-12-14 15:30\n\n**Dana** 0:01\nHow are you?\n\n**Guest 1** 0:04\nCafé is fine, thanks.\n\n' +
    '**Guest 2** 0:08\nMe too.\n\n**Dana** 0:12\nGreat.\n')
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['mic.m4a', 'others.m4a', 'transcript.json', 'transcript.md'])
})

test('the others heard by the mic are not written down as the coach', async t => {
  const dir = callFolder(t, { mic: [40, '1'], others: [40, '1'] })
  const guest = [...say('I raised my prices last week and nobody left.', 2, 'spk:0'), ...say('Yeah.', 10, 'spk:0'), ...say('so I think the offer is good', 20, 'spk:0')]
  const leak = [...say('I raised my prizes last week and nobody left.', 2.1), ...say('Yeah.', 10.1)]   // one word misheard
  const coach = [...say('That is wonderful news.', 4.9), ...say('but the price matters', 20.4), ...say('Yeah.', 30)]
  await transcribeCall(dir, { send: async r => reply(isOthers(r) ? guest : [...leak, ...coach].sort((a, b) => a[1] - b[1])) })
  const { md, json } = read(dir)
  // "the" was said by both at once, inside the coach's own sentence: it stays. The last "Yeah." is the coach's own.
  assert.strictEqual(said(json, 'Coach'), 'That is wonderful news. but the price matters Yeah.')
  assert.strictEqual(said(json, 'c0 spk:0'), 'I raised my prices last week and nobody left. Yeah. so I think the offer is good')
  assert.match(md, /\*\*Guest\*\* 0:02\n/)
})

test('a long call: pieces under 15 minutes, silence not sent, times of the whole call', async t => {
  // Sound at 100 to 110 s, 400 to 700 s, 800 to 1000 s (so the cut falls in the silence at 750 s) and 1300 to 1310 s.
  const dir = callFolder(t, { others: [1500, 'between(t,100,110)+between(t,400,700)+between(t,800,1000)+between(t,1300,1310)'], mic: [1500, '0'] })
  const sent = []
  await transcribeCall(dir, {
    send: async r => {
      const h = heard(r)
      sent.push(Math.round(h.seconds))
      return reply(h.tones.flatMap((at, i) => [[`tone${i}`, at.toFixed(3), (at + 0.2).toFixed(3), 'spk:0'], ['x', at + 0.3, at + 0.4, `spk:${i}`]]))
    },
  })
  assert.deepStrictEqual(sent, [314, 214])     // 1500 s of call, 528 s sent; the silent mic not at all
  const { md, json } = read(dir)
  const starts = json.words.filter(w => w.text.startsWith('tone')).map(w => w.start)
  assert.strictEqual(starts.length, 4)
  for (const [i, at] of [100, 400, 800, 1300].entries()) assert.ok(Math.abs(starts[i] - at) < 0.1, `${starts[i]} should be ${at}`)
  assert.deepStrictEqual([...new Set(json.words.map(w => w.speaker.split(' ')[0]))], ['c0', 'c1'])
  assert.match(md, /numbered again/)
  assert.match(md, /\*\*Guest 1 \(part 2\)\*\* 13:20\n/)
})

test('a failed piece leaves no transcript behind', async t => {
  const dir = callFolder(t, { mic: [5, '1'] })
  await assert.rejects(transcribeCall(dir, { send: async () => ({ status: 'failed' }) }), /did not finish mic\.m4a, piece 1/)
  assert.deepStrictEqual(fs.readdirSync(dir), ['mic.m4a'])
  await assert.rejects(transcribeCall(os.tmpdir(), { send: async () => reply([]) }), /No mic\.m4a or others\.m4a/)
})

test('a piece already answered is not sent again after a failure', async t => {
  const dir = callFolder(t, { mic: [5, '1'], others: [5, '1'] })
  let sent = 0
  const flaky = async () => { if (++sent === 2) throw new Error('offline'); return reply([]) }
  await assert.rejects(transcribeCall(dir, { send: flaky }), /offline/)
  await transcribeCall(dir, { send: flaky })
  assert.strictEqual(sent, 3)   // mic, others (failed), others again
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['mic.m4a', 'others.m4a', 'transcript.json', 'transcript.md'])
})

test('geminiDirect waits when Google is busy and stops on a permanent error', async t => {
  const waits = [], answers = []
  t.mock.method(globalThis, 'setTimeout', (f, ms) => { waits.push(ms); setImmediate(f) })
  t.mock.method(globalThis, 'fetch', async () => {
    const [status, body] = answers.shift()
    if (!status) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(body), { status })
  })
  answers.push([429, { error: { message: 'Please retry in 12.5s.' } }], [503, {}], [0], [200, { status: 'completed' }])
  assert.deepStrictEqual(await geminiDirect('test-key')({}), { status: 'completed' })
  assert.deepStrictEqual(waits, [17_500, 30_000, 30_000])
  answers.push([403, { error: { message: 'API key not valid.' } }])
  await assert.rejects(geminiDirect('test-key')({}), /^Error: Gemini refused the API key: API key not valid\.$/)
  answers.push(...Array(8).fill([429, { error: { message: 'quota' } }]))
  await assert.rejects(geminiDirect('test-key')({}), /over its limit: quota/)
})

test('throughServer sends only the sound, waits like the other one, and stops when there is no plan or no sign-in', async t => {
  const sent = [], answers = [], waits = []
  t.mock.method(globalThis, 'setTimeout', (f, ms) => { waits.push(ms); setImmediate(f) })
  t.mock.method(globalThis, 'fetch', async (url, o) => { sent.push([url, o]); const [status, body] = answers.shift(); return new Response(JSON.stringify(body), { status }) })
  const send = throughServer('https://s/api', async () => 'pass')
  const request = apart => ({ input: [{ data: Buffer.from('mp3').toString('base64') }], generation_config: { transcription_config: { mode: { type: 'verbatim', ...(apart && { diarization_mode: 'speaker' }) } } } })
  answers.push([503, { error: { code: 'LATER', message: 'Google is busy. retry in 12.5s' } }], [200, { status: 'completed' }])
  assert.deepStrictEqual(await send(request(true)), { status: 'completed' })
  assert.deepStrictEqual(waits, [17_500])
  assert.strictEqual(sent[0][0], 'https://s/api/transcribe?apart=1')
  assert.strictEqual(sent[0][1].headers.authorization, 'Bearer pass')
  assert.strictEqual(sent[0][1].body.toString(), 'mp3')
  for (const [status, code] of [[402, 'HOURS_USED'], [402, 'PLAN_ENDED'], [401, 'SIGN_IN_AGAIN']]) {
    answers.push([status, { error: { code, message: 'no' } }])
    await assert.rejects(send(request()), { code })
  }
  assert.strictEqual(sent.at(-1)[0], 'https://s/api/transcribe')
  await assert.rejects(throughServer('https://s/api', async () => { throw Object.assign(new Error('x'), { code: 'SIGN_IN_AGAIN' }) })(request()), { code: 'SIGN_IN_AGAIN' })
  assert.strictEqual(waits.length, 1)
})
