const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createQueue } = require('../lib/queue.js')

/** A queue on a throwaway folder, with stand-ins for the real work. `o` overrides them. */
function setup(t, o = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const s = { now: 1_000_000, sent: [], shared: [], onCall: false, settings: { uploadVideos: true, shareWith: '', folder: '' }, connected: true, uploadError: null, ...o }
  const write = (dir, files) => { for (const f of files) fs.writeFileSync(path.join(dir, f), f); return files }
  const make = () => createQueue({
    folder, now: () => s.now, onCall: () => s.onCall, settings: () => s.settings,
    finish: s.finish || (async dir => ({ files: write(dir, ['screen.mp4', 'camera.mp4', 'mic.m4a']), durationSeconds: 60 })),
    transcribe: 'transcribe' in s ? s.transcribe : async dir => ({ files: write(dir, ['transcript.md']) }),
    drive: () => s.connected && {
      uploadCall: async (dir, files, { onProgress }) => {
        onProgress({ sent: 1, total: 2 })
        if (s.uploadError) throw Object.assign(new Error('x'), { code: s.uploadError })
        s.sent.push(files)
        return { folderId: 'F', folderUrl: 'https://drive/F' }
      },
      share: async (id, email) => s.shared.push(email),
    },
  })
  const add = (q, id = 'call') => { q.add(id, { title: 'Zoom', startedAt: 1, stage: 'finish', cuts: [] }); write(q.dirOf(id), ['screen.mkv', 'camera.mkv', 'mic.webm', 'session.json']) }
  return { s, make, add, folder }
}
const here = (folder, id = 'call') => fs.readdirSync(path.join(folder, id)).sort()

test('finish, transcript, upload, share; the raw files go, and a week later the rest', async t => {
  const { s, make, add, folder } = setup(t, { settings: { uploadVideos: true, shareWith: 'team@example.com' } })
  const q = make(); add(q)
  await q.kick()
  assert.deepStrictEqual(s.sent, [['screen.mp4', 'camera.mp4', 'mic.m4a', 'transcript.md']])
  assert.deepStrictEqual(s.shared, ['team@example.com'])
  assert.strictEqual(q.list()[0].status, 'inDrive')
  assert.deepStrictEqual(here(folder), ['call.json', 'camera.mp4', 'mic.m4a', 'screen.mp4', 'session.json', 'transcript.md'])
  s.now += 6 * 24 * 3600_000; q.tidy(); assert.ok(here(folder).includes('screen.mp4'))
  s.now += 2 * 24 * 3600_000; q.tidy(); assert.deepStrictEqual(here(folder), ['call.json', 'session.json'])
  assert.strictEqual(q.list()[0].status, 'inDrive')
})
test('videos that were not uploaded are never deleted', async t => {
  const { s, make, add, folder } = setup(t, { settings: { uploadVideos: false, shareWith: '' } })
  const q = make(); add(q)
  await q.kick()
  assert.deepStrictEqual(s.sent, [['mic.m4a', 'transcript.md']])
  s.now += 30 * 24 * 3600_000; q.tidy()
  assert.deepStrictEqual(here(folder), ['call.json', 'camera.mp4', 'screen.mp4', 'session.json'])
})
test('a full Drive waits and says so; after a restart it goes on without doing the rest again', async t => {
  let finished = 0
  const { s, make, add } = setup(t, { uploadError: 'DRIVE_FULL', finish: async () => { finished++; return { files: ['mic.m4a'], durationSeconds: 1 } } })
  const q = make(); add(q)
  await q.kick()
  assert.deepStrictEqual([q.problem, q.waiting, q.list()[0].status], ['DRIVE_FULL', 1, 'waiting'])
  s.uploadError = null
  const again = make(); again.load()
  await again.kick()
  assert.deepStrictEqual([finished, again.problem, again.list()[0].status], [1, '', 'inDrive'])
})
test('not signed in: the files are finished and stay on the computer, and go up after the sign-in', async t => {
  const { s, make, add } = setup(t, { connected: false })
  const q = make(); add(q)
  await q.kick()
  assert.strictEqual(q.list()[0].status, 'onComputer')
  s.connected = true
  await q.kick()
  assert.strictEqual(q.list()[0].status, 'inDrive')
})
test('a chosen folder: the call is copied there, with or without Drive', async t => {
  const chosen = fs.mkdtempSync(path.join(os.tmpdir(), 'chosen-'))
  t.after(() => fs.rmSync(chosen, { recursive: true, force: true }))
  const { s, make, add, folder } = setup(t, { connected: false, settings: { uploadVideos: true, shareWith: '', folder: chosen } })
  const q = make(); add(q)
  await q.kick()
  assert.strictEqual(q.list()[0].status, 'inFolder')
  assert.deepStrictEqual(here(chosen), ['camera.mp4', 'mic.m4a', 'screen.mp4', 'transcript.md'])
  s.now += 8 * 24 * 3600_000; q.tidy()
  assert.deepStrictEqual([here(folder), here(chosen).length], [['call.json', 'session.json'], 4])
  s.connected = true; add(q, 'both')
  await q.kick()
  assert.deepStrictEqual([s.sent.length, q.get('both').stage, here(chosen, 'both').length], [1, 'done', 4])
})
test('a chosen folder that is gone: Drive still gets the call, and the folder later, once each', async t => {
  const chosen = path.join(os.tmpdir(), `gone-${process.pid}`)
  t.after(() => fs.rmSync(chosen, { recursive: true, force: true }))
  const { s, make, add } = setup(t, { settings: { uploadVideos: true, shareWith: '', folder: chosen } })
  const q = make(); add(q)
  await q.kick()
  assert.deepStrictEqual([q.problem, s.sent.length, fs.existsSync(chosen)], ['FOLDER', 1, false])
  fs.mkdirSync(chosen); s.now += 11 * 60_000
  await q.kick()
  assert.deepStrictEqual([q.problem, s.sent.length, q.get('call').stage, here(chosen).length], ['', 1, 'done', 4])
})
test('nothing starts during a call, and an upload steps aside for one', async t => {
  const { s, make, add } = setup(t, { onCall: true, transcribe: null })
  const q = make(); add(q)
  await q.kick()
  assert.strictEqual(q.get('call').stage, 'finish')
  s.onCall = false
  let asked = 0
  Object.defineProperty(s, 'onCall', { get: () => ++asked === 4 })   // the call begins while the upload reports progress
  await q.kick()
  assert.deepStrictEqual([s.sent.length, q.problem, q.list()[0].note], [1, '', 'No transcript'])
})
test('no transcript after three tries: the call goes to Drive without one', async t => {
  const { s, make, add } = setup(t, { transcribe: async () => { throw new Error('refused') } })
  const q = make(); add(q)
  for (let i = 0; i < 4; i++) { await q.kick(); s.now += 61_000 }
  assert.deepStrictEqual([s.sent, q.list()[0].note], [[['screen.mp4', 'camera.mp4', 'mic.m4a']], 'No transcript'])
})
test('files that cannot be finished: the raw recording is kept', async t => {
  const { make, add, folder } = setup(t, { finish: async () => { throw new Error('broken') } })
  const q = make(); add(q)
  await q.kick()
  assert.strictEqual(q.list()[0].status, 'failed')
  assert.ok(here(folder).includes('screen.mkv'))
})
test('a call cut off by a crash is finished at the next start', async t => {
  const { make } = setup(t)
  make().add('call', { title: 'Zoom', startedAt: 1, stage: 'recording', cuts: [] })
  const q = make(); q.load()
  await q.kick()
  assert.strictEqual(q.list()[0].status, 'inDrive')
})
test('the server says no hours or no plan: the call goes up without a transcript, and its row says why', async t => {
  for (const [code, note] of [['HOURS_USED', 'No transcript: monthly hours used'], ['PLAN_ENDED', 'No transcript: no plan']]) {
    const { s, make, add } = setup(t, { transcribe: async () => { throw Object.assign(new Error('x'), { code }) } })
    const q = make(); add(q)
    await q.kick()
    assert.deepStrictEqual([s.sent.length, q.list()[0].status, q.list()[0].note], [1, 'inDrive', note])
  }
})
test('a lost sign-in or no internet never costs a transcript: the call waits', async t => {
  for (const code of ['SIGN_IN_AGAIN', 'OFFLINE', 'LATER']) {
    const { s, make, add } = setup(t, { transcribe: async () => { throw Object.assign(new Error('x'), { code }) } })
    const q = make(); add(q)
    for (let i = 0; i < 5; i++) { await q.kick(); s.now += 3600_000 }
    assert.deepStrictEqual([s.sent.length, q.get('call').stage, q.problem], [0, 'transcribe', code === 'SIGN_IN_AGAIN' ? code : ''])
  }
})
