// node --test test/drive.test.js      No real Google: a small fake one runs inside this file.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { signIn, createDrive } = require('../lib/drive.js')

const KB256 = 256 * 1024
const MB = 1024 * 1024
const SCOPE = 'https://www.googleapis.com/auth/drive.file'

/** A Drive that follows Google's written rules. `on(req, fake)` may step in first: return true when it has answered. */
async function fakeDrive(t) {
  const fake = {
    items: new Map(), sessions: new Map(), puts: [], refreshes: 0, next: 1, on: null,
    token: 'access-1', tokenAnswer: null, about: { user: { emailAddress: 'coach@example.com' }, storageQuota: { limit: '1000', usage: '400' } },
  }
  const reply = (res, status, body, headers = {}) => res.writeHead(status, headers).end(body && JSON.stringify(body))
  fake.refuse = (res, status, reason) => reply(res, status, { error: { code: status, errors: [{ reason }] } })
  const alive = item => item && !item.trashed && (!item.parents || alive(fake.items.get(item.parents[0])))

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, fake.base)
    if (req.method !== 'PUT') {
      req.text = ''
      for await (const piece of req) req.text += piece
    }
    if (url.pathname === '/token') {
      fake.refreshes++
      const form = new URLSearchParams(req.text)
      fake.form = form
      if (fake.tokenAnswer) return reply(res, fake.tokenAnswer[0], fake.tokenAnswer[1])
      fake.token = `access-${fake.refreshes + 1}`
      return reply(res, 200, { access_token: fake.token, expires_in: 3600, scope: SCOPE, ...(fake.pass && { id_token: `${fake.pass}-${fake.refreshes}` }) })
    }
    if (await fake.on?.(req, res, url)) return
    if (req.headers.authorization !== `Bearer ${fake.token}`) return fake.refuse(res, 401, 'authError')
    const json = () => JSON.parse(req.text)

    if (url.pathname === '/drive/v3/about') return reply(res, 200, fake.about)
    if (url.pathname === '/drive/v3/files/generateIds') return reply(res, 200, { ids: [`id${fake.next++}`] })
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const roots = [...fake.items.values()].filter(i => i.appProperties?.role === 'root' && alive(i))
      return reply(res, 200, { files: roots.map(i => ({ id: i.id })) })
    }
    if (url.pathname === '/drive/v3/files') {
      if (fake.items.has(json().id)) return fake.refuse(res, 409, 'fileIdInUse')
      fake.items.set(json().id, json())
      return reply(res, 200, { id: json().id })
    }
    if (url.pathname.endsWith('/permissions')) {
      fake.shared = { path: url.pathname, ...json() }
      return reply(res, 200, {})
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const item = fake.items.get(url.pathname.split('/').pop())
      if (!item) return fake.refuse(res, 404, 'notFound')
      return reply(res, 200, { trashed: !alive(item), size: item.data && String(item.data.length), webViewLink: `https://drive.test/${item.id}` })
    }
    if (req.method === 'POST') {   // a new upload session
      if (fake.items.has(json().id)) return fake.refuse(res, 409, 'fileIdInUse')
      const key = `s${fake.next++}`
      fake.sessions.set(key, { meta: json(), total: Number(req.headers['x-upload-content-length']), data: Buffer.alloc(0) })
      return reply(res, 200, null, { location: `${fake.base}/upload/session/${key}` })
    }

    // A piece of a file, or the question "how much do you have?"
    const session = fake.sessions.get(url.pathname.split('/').pop())
    if (!session) return fake.refuse(res, 404, 'notFound')
    const range = req.headers['content-range']
    fake.puts.push(range)
    const start = Number(/bytes (\d+)-/.exec(range)?.[1])
    const pieces = []
    const store = limit => {   // only whole blocks of 256 KB survive, unless it is the end of the file
      let piece = Buffer.concat(pieces)
      if (limit !== undefined) piece = piece.subarray(0, limit)
      if (start + piece.length < session.total) piece = piece.subarray(0, Math.floor(piece.length / KB256) * KB256)
      session.data = Buffer.concat([session.data, piece])
    }
    const part = fake.part?.shift()   // { drop: bytes } cuts the line after that many; { take: bytes } keeps only that many
    let got = 0
    try {
      for await (const piece of req) {
        pieces.push(piece)
        got += piece.length
        if (got >= part?.drop) { store(); return req.socket.destroy() }
      }
    } catch { return }   // the other side hung up
    if (pieces.length) {
      assert.equal(start, session.data.length, 'a piece must start where the last one ended')
      assert.ok(got % KB256 === 0 || start + got === session.total, 'pieces are multiples of 256 KB')
      store(part?.take)
    }
    if (session.data.length < session.total) {
      return reply(res, 308, null, session.data.length ? { range: `bytes=0-${session.data.length - 1}` } : {})
    }
    fake.items.set(session.meta.id, { ...session.meta, data: session.data })
    if (part?.loseAnswer) return req.socket.destroy()
    reply(res, 200, { id: session.meta.id })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  fake.base = `http://127.0.0.1:${server.address().port}`
  fake.fetch = (url, options) => fetch(String(url).replace('https://oauth2.googleapis.com', fake.base), options)
  fake.stop = () => new Promise(r => { server.close(r); server.closeAllConnections() })
  t.after(fake.stop)
  fake.named = name => [...fake.items.values()].filter(i => i.name === name)
  fake.drive = (more = {}) => createDrive({
    clientId: 'client', clientSecret: 'hush', fetch: fake.fetch, apiBase: fake.base, waitMs: 1,
    tokens: { access_token: fake.token, refresh_token: 'refresh-1', expires_at: Date.now() + 3_600_000 }, ...more,
  })
  return fake
}

/** A call on disk, and a state that is written out and read back like the app does. */
function aCall(t, sizes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const data = {}
  for (const [name, size] of Object.entries(sizes)) fs.writeFileSync(path.join(dir, name), data[name] = crypto.randomBytes(size))
  let saved = '{}'
  const call = {
    data, progress: [], saved: () => JSON.parse(saved),
    upload: (drive, more) => drive.uploadCall(dir, Object.keys(sizes), {
      folderName: 'Zoom - Weekly call', state: JSON.parse(saved), saveState: s => { saved = JSON.stringify(s) },
      onProgress: p => call.progress.push(p), ...more,
    }),
    arrived: fake => {
      assert.equal(fake.named('Zoom - Weekly call').length, 1, 'one folder for the call')
      for (const name in data) {
        assert.equal(fake.named(name).length, 1, `${name} is there once`)
        assert.ok(fake.named(name)[0].data.equals(data[name]), `${name} is whole`)
      }
    },
  }
  return call
}

test('uploads a call, reuses the main folder, reports progress', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'screen.mp4': 17 * MB + 5, 'empty.md': 0, 'mic.m4a': 1000 })
  const drive = fake.drive()
  const { folderId, folderUrl } = await call.upload(drive)
  call.arrived(fake)
  assert.equal(folderUrl, `https://drive.test/${folderId}`)
  assert.equal(fake.named('screen.mp4')[0].parents[0], folderId)
  assert.deepEqual(call.progress.at(-1), { file: 'mic.m4a', sent: 17 * MB + 1005, total: 17 * MB + 1005 })
  assert.ok(Object.values(call.saved().files).every(f => f.done && !f.session))

  // Renamed and moved by the person, and a new start of the app: still the same one. Two at once make no second either.
  fake.named('Rec to Repurpose')[0].name = 'My calls'
  const again = fake.drive()
  await Promise.all([1, 2].map(n => aCall(t, { 'a.md': 5 }).upload(again, { folderName: `call ${n}` })))
  assert.equal(fake.named('Rec to Repurpose').length, 0)
  assert.equal(fake.named('call 1')[0].parents[0], fake.named('My calls')[0].id)
  assert.equal(fake.named('call 2')[0].parents[0], fake.named('My calls')[0].id)
})

test('two first calls at once make one main folder; a trashed one is replaced', async t => {
  const fake = await fakeDrive(t)
  const drive = fake.drive()
  await Promise.all([1, 2].map(n => aCall(t, { 'a.md': 5 }).upload(drive, { folderName: `call ${n}` })))
  assert.equal(fake.named('Rec to Repurpose').length, 1)
  fake.named('Rec to Repurpose')[0].trashed = true
  await aCall(t, { 'a.md': 5 }).upload(drive, { folderName: 'call 3' })
  const [old, fresh] = fake.named('Rec to Repurpose')
  assert.ok(old.trashed && !fresh.trashed)
  assert.equal(fake.named('call 3')[0].parents[0], fresh.id)
})

test('goes on from what Google kept: part of a piece, a cut line, a lost last answer', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'screen.mp4': 17 * MB })
  fake.part = [{ take: 3 * MB + 100 }, { drop: 2 * MB }, undefined, undefined, undefined, { loseAnswer: true }]
  await call.upload(fake.drive())
  call.arrived(fake)
  assert.equal(fake.puts[1], `bytes ${3 * MB}-${11 * MB - 1}/${17 * MB}`, 'after a half-kept piece')
  assert.equal(fake.puts[2], `bytes */${17 * MB}`, 'asks after a cut')
  assert.equal(fake.sessions.size, 1, 'one upload session all the way')
})

test('offline, then a restart of the app: same folder, same session, only the rest is sent', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'first.m4a': 1000, 'screen.mp4': 20 * MB })
  let sent = 0
  fake.on = req => {   // the line dies after the first 8 MB of the second file
    if (req.method === 'PUT' && ++sent > 2) return req.socket.destroy(), true
  }
  await assert.rejects(call.upload(fake.drive()), { code: 'OFFLINE' })
  const state = call.saved()
  assert.ok(state.files['first.m4a'].done && state.files['screen.mp4'].session)
  fake.on = null
  fake.puts = []
  await call.upload(fake.drive())
  call.arrived(fake)
  assert.deepEqual(fake.puts.slice(0, 2), [`bytes */${20 * MB}`, `bytes ${8 * MB}-${16 * MB - 1}/${20 * MB}`])
  assert.equal(fake.sessions.size, 2)
})

test('the answer to "make the folder" is lost: no second folder', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'a.md': 5 })
  const lost = new Set()
  fake.on = (req, res, url) => {
    if (req.method !== 'POST' || url.pathname !== '/drive/v3/files') return
    const item = JSON.parse(req.text)
    if (lost.has(item.id)) return
    lost.add(item.id)
    fake.items.set(item.id, item)
    req.socket.destroy()
    return true
  }
  await call.upload(fake.drive())
  call.arrived(fake)
  assert.equal(lost.size, 2)
  assert.equal(fake.items.size, 3)
})

test('an expired session starts that one file again; a file that did arrive is not sent twice', async t => {
  for (const status of [404, 410]) {
    const fake = await fakeDrive(t)
    const call = aCall(t, { 'screen.mp4': 10 * MB })
    let puts = 0
    fake.on = (req, res) => {
      if (req.method === 'PUT' && ++puts === 2) { req.resume(); fake.refuse(res, status, 'notFound'); return true }
    }
    await call.upload(fake.drive())
    call.arrived(fake)
    assert.equal(fake.sessions.size, 2)
  }
  // Finished, but the app died before it could write that down, and the session has expired since.
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'screen.mp4': MB })
  let state
  await call.upload(fake.drive(), { saveState: s => { if (!s.files?.['screen.mp4']?.done) state = structuredClone(s) } })
  fake.sessions.clear()
  await call.upload(fake.drive(), { state })
  call.arrived(fake)
  assert.equal(fake.sessions.size, 0)
})

test('a session that is refused every time ends in OTHER, not in an endless loop', async t => {
  const fake = await fakeDrive(t)
  fake.on = (req, res) => { if (req.method === 'PUT') { req.resume(); fake.refuse(res, 400, 'badRequest'); return true } }
  await assert.rejects(aCall(t, { 'a.md': 5 }).upload(fake.drive()), { code: 'OTHER' })
  assert.equal(fake.sessions.size, 3)
})

test('the call folder was trashed halfway: everything goes into a new one', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'a.md': 5 })
  const first = await call.upload(fake.drive())
  fake.items.get(first.folderId).trashed = true
  const second = await call.upload(fake.drive())
  assert.notEqual(second.folderId, first.folderId)
  assert.equal(fake.named('a.md').length, 2)
})

test('a full Drive, a busy Drive, a broken Drive', async t => {
  const fake = await fakeDrive(t)
  const call = aCall(t, { 'screen.mp4': MB })
  fake.on = (req, res, url) => { if (url.pathname.startsWith('/upload')) { req.resume(); fake.refuse(res, 403, 'storageQuotaExceeded'); return true } }
  await assert.rejects(call.upload(fake.drive()), { code: 'DRIVE_FULL' })

  const answers = [[403, 'rateLimitExceeded'], [429, 'rateLimitExceeded'], [503, '']]
  fake.on = (req, res) => { if (answers.length) { req.resume(); fake.refuse(res, ...answers.shift()); return true } }
  await call.upload(fake.drive())
  call.arrived(fake)

  let asked = 0
  fake.on = (req, res) => { asked++; fake.refuse(res, 500, 'backendError'); return true }
  await assert.rejects(fake.drive().account(), { code: 'OTHER' })
  assert.equal(asked, 6)
  await assert.rejects(aCall(t, {}).upload(createDrive({ tokens: { expires_at: Infinity }, apiBase: 'http://127.0.0.1:9', waitMs: 1 })), { code: 'OFFLINE' })
})

test('a file missing on disk is OTHER, not a disk code', async t => {
  const fake = await fakeDrive(t)
  await assert.rejects(fake.drive().uploadCall(os.tmpdir(), ['not-there.mp4'], { folderName: 'x', state: {}, saveState() {} }), { code: 'OTHER' })
})

test('tokens: refreshed once when old, refreshed on a 401, and SIGN_IN_AGAIN when that is over', async t => {
  const fake = await fakeDrive(t)
  const kept = []
  const old = { access_token: 'stale', refresh_token: 'refresh-1', expires_at: Date.now() - 1 }
  const drive = fake.drive({ tokens: old, onTokens: x => kept.push(x) })
  await Promise.all([drive.account(), drive.account()])
  assert.equal(fake.refreshes, 1)
  assert.equal(fake.form.get('grant_type'), 'refresh_token')
  assert.equal(kept[0].refresh_token, 'refresh-1', 'the refresh token is kept')
  assert.ok(kept[0].expires_at > Date.now() + 3_000_000)

  fake.token = 'revoked-early'   // Google stops taking ours although it looks fresh
  await drive.account()
  assert.equal(fake.refreshes, 2)

  fake.on = (req, res) => { fake.refuse(res, 401, 'authError'); return true }
  await assert.rejects(drive.account(), { code: 'SIGN_IN_AGAIN' })
  fake.tokenAnswer = [400, { error: 'invalid_grant' }]
  await assert.rejects(drive.account(), err => err.code === 'SIGN_IN_AGAIN' && !/access-|refresh-/.test(err.message + err.stack))
})

test('the pass for the server: kept while it is good, renewed with the tokens, and an old sign-in has none', async t => {
  const fake = await fakeDrive(t)
  await assert.rejects(fake.drive().pass(), { code: 'SIGN_IN_AGAIN' })
  const tokens = { access_token: 'a', refresh_token: 'r', id_token: 'first', expires_at: Date.now() + 3_600_000 }
  assert.equal(await fake.drive({ tokens }).pass(), 'first')
  fake.pass = 'pass'
  assert.equal(await fake.drive({ tokens: { ...tokens, expires_at: Date.now() } }).pass(), 'pass-1')
})

test('account and share', async t => {
  const fake = await fakeDrive(t)
  const drive = fake.drive()
  assert.deepEqual(await drive.account(), { email: 'coach@example.com', freeBytes: 600 })
  fake.about.storageQuota = { usage: '400' }
  assert.equal((await drive.account()).freeBytes, null)
  await drive.share('folder1', 'team@example.com')
  assert.deepEqual(fake.shared, { path: '/drive/v3/files/folder1/permissions', type: 'user', role: 'reader', emailAddress: 'team@example.com' })
})

// --- Sign-in. The "browser" is a function that gets the address and calls back like Google would.

const good = { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: SCOPE }
/** Runs signIn; `visit(back, query)` plays the person: back(params) is Google sending the browser to the app. */
async function trySignIn(visit, { answer = [200, good], timeoutMs } = {}) {
  let sent, query
  const pages = []
  const tokens = signIn({
    clientId: 'client', clientSecret: 'hush', timeoutMs,
    fetch: async (url, options) => { sent = options.body; return new Response(JSON.stringify(answer[1]), { status: answer[0] }) },
    openBrowser: url => {
      query = new URL(url).searchParams
      const back = params => fetch(`${query.get('redirect_uri')}/?${new URLSearchParams(params)}`).then(async r => pages.push([r.status, await r.text()]))
      pages.done = visit(back, query)
      pages.done?.catch(() => {})
    },
  })
  const result = await tokens.catch(err => err)
  await pages.done
  return { result, pages, query, sent }
}

test('sign-in: right request, strangers ignored, tokens back, server gone', async () => {
  const { result, pages, query, sent } = await trySignIn(async (back, q) => {
    await back({ code: 'evil', state: 'wrong' })
    await back({ code: 'the-code', state: q.get('state') })
  })
  assert.equal(result.access_token, 'a')
  assert.equal(result.refresh_token, 'r')
  assert.ok(result.expires_at > Date.now())
  assert.match(query.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(query.get('scope'), `openid email ${SCOPE}`)
  assert.equal(query.get('code_challenge_method'), 'S256')
  assert.equal(crypto.createHash('sha256').update(sent.get('code_verifier')).digest('base64url'), query.get('code_challenge'))
  assert.equal(sent.get('code'), 'the-code')
  assert.equal(sent.get('redirect_uri'), query.get('redirect_uri'))
  assert.equal(pages[0][0], 404)
  assert.match(pages[1][1], /You can close this tab/)
  await assert.rejects(fetch(query.get('redirect_uri')), 'nothing listens any more')
})

test('sign-in: declined, never finished, permission unticked, refused, no browser', async () => {
  const yes = (back, q) => back({ code: 'c', state: q.get('state') })
  const declined = await trySignIn((back, q) => back({ error: 'access_denied', state: q.get('state') }))
  assert.equal(declined.result.code, 'SIGN_IN_AGAIN')
  assert.match(declined.pages[0][1], /not connected/)
  assert.equal((await trySignIn(() => {}, { timeoutMs: 50 })).result.code, 'SIGN_IN_AGAIN')
  const unticked = await trySignIn(yes, { answer: [200, { ...good, scope: 'openid' }] })
  assert.equal(unticked.result.code, 'SIGN_IN_AGAIN')
  assert.match(unticked.pages[0][1], /not connected/)
  assert.equal((await trySignIn(yes, { answer: [401, { error: 'invalid_client' }] })).result.code, 'OTHER')
  await assert.rejects(signIn({ clientId: 'c', openBrowser: () => { throw new Error('no browser') } }), { code: 'OTHER' })
})
