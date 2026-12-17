// Google Drive: sign in, and file a call's folder in the coach's own Drive.
// The permission is drive.file: the app sees only what it made itself, nothing else in the person's Drive.
// It is also enough to read the account's email address and free space. "openid email" adds a pass signed by Google
// (the id token) that tells my server who is asking. It opens nothing in the person's Google account.
//
// Every error thrown here has a `code`:
//   OFFLINE        no connection; call uploadCall again later with the same state
//   DRIVE_FULL     the person has to make room
//   SIGN_IN_AGAIN  no longer (or not yet) signed in: show the sign-in button
//   OTHER          anything else; the message says what, and never holds a token or an upload address
//
// Rules checked 2026-12-16: developers.google.com/identity/protocols/oauth2/native-app
//                           developers.google.com/workspace/drive/api/guides/manage-uploads
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const SCOPE = 'https://www.googleapis.com/auth/drive.file'
const SCOPES = `openid email ${SCOPE}`
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const ROOT_NAME = 'Rec to Repurpose'
const FOLDER = 'application/vnd.google-apps.folder'
const CHUNK = 8 * 1024 * 1024        // Google wants multiples of 256 KB. This much of a file is in memory at a time.
const REQUEST_MS = 5 * 60_000        // a connection that died in its sleep must not hang the upload forever
const TRIES = 5                      // waits of about 1, 2, 4, 8 and 16 s before giving up
const CODES = ['OFFLINE', 'DRIVE_FULL', 'SIGN_IN_AGAIN', 'OTHER']

const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra)

/** One request. Any answer comes back as it is; no answer at all is OFFLINE. */
async function ask(fetch, url, options) {
  let res, text
  try {
    // 'manual': Drive's "308, send me more" is not a redirect, though fetch would take it for one.
    res = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_MS) })
    text = await res.text()
  } catch {
    throw fail('OFFLINE', 'Could not reach Google', { retry: true })
  }
  let body = {}
  try { body = JSON.parse(text) } catch { /* empty, or an error page */ }
  return { status: res.status, headers: res.headers, body }
}

async function askForTokens(fetch, { clientId, clientSecret }, params) {
  const { status, body } = await ask(fetch, TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, ...(clientSecret && { client_secret: clientSecret }), ...params }),
  })
  if (status === 200) return body
  if (body.error === 'invalid_grant') throw fail('SIGN_IN_AGAIN', 'Google no longer accepts this sign-in')
  throw fail('OTHER', `Google refused the sign-in (${status} ${body.error ?? ''})`, { retry: status === 429 || status >= 500 })
}

/** What the caller keeps (encrypted). Google sends the refresh token only at sign-in, so a refresh leaves the old one be. */
const keep = t => ({
  access_token: t.access_token,
  expires_at: Date.now() + t.expires_in * 1000,
  ...(t.refresh_token && { refresh_token: t.refresh_token }),
  ...(t.id_token && { id_token: t.id_token }),
})

function page(res, title, text, status = 200) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><body style="font:18px/1.5 system-ui,sans-serif;max-width:30em;margin:20vh auto;padding:0 1em">
<h1 style="font-size:1.5em">${title}</h1><p>${text}</p></body></html>`)
}

/**
 * Signs in with the person's own browser; Google sends the answer to a small server on this computer.
 * openBrowser(url) opens the page. Resolves to { access_token, refresh_token, expires_at }.
 * A closed tab can't be noticed, so that ends with the timeout. Denied and timed out are both SIGN_IN_AGAIN.
 */
async function signIn({ clientId, clientSecret, openBrowser, fetch = globalThis.fetch, timeoutMs = 5 * 60_000 }) {
  const verifier = crypto.randomBytes(32).toString('base64url')   // 43 characters, the shortest Google allows
  const state = crypto.randomBytes(16).toString('base64url')
  const server = http.createServer()
  let timer
  try {
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok))
    const redirect = `http://127.0.0.1:${server.address().port}`
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES, state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })
    const { code, res } = await new Promise((ok, no) => {
      timer = setTimeout(() => no(fail('SIGN_IN_AGAIN', 'The sign-in was not finished in the browser')), timeoutMs)
      server.on('request', (req, res) => {
        const query = new URLSearchParams(req.url.split('?')[1])
        // Not our sign-in (the browser asking for an icon, another program guessing): keep waiting for the real one.
        if (query.get('state') !== state) return page(res, 'Nothing here', 'This page belongs to Rec to Repurpose.', 404)
        if (query.get('code')) return ok({ code: query.get('code'), res })
        page(res, 'Google Drive is not connected', 'You can close this tab and try again from the app.')
        no(fail('SIGN_IN_AGAIN', 'The sign-in was declined'))
      })
      Promise.resolve(openBrowser(url)).catch(no)
    })
    try {
      const tokens = await askForTokens(fetch, { clientId, clientSecret },
        { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect })
      // Google lets people leave a permission unticked and still sends them back as signed in.
      if (!tokens.scope?.split(' ').includes(SCOPE)) throw fail('SIGN_IN_AGAIN', 'The Google Drive permission was not given')
      page(res, 'Google Drive is connected', 'You can close this tab.')
      return keep(tokens)
    } catch (err) {
      page(res, 'Google Drive is not connected', 'Something went wrong. You can close this tab and try again from the app.')
      throw err
    }
  } catch (err) {
    throw coded(err)
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

/** Disk errors and the like carry codes of their own (ENOENT); the caller is promised only ours. */
const coded = err => CODES.includes(err.code) ? err : fail('OTHER', err.message, { cause: err })

/** Turns an answer of 400 or more into an error. `retry`: waiting a little may be enough. */
function refusal({ status, body }) {
  const reason = body.error?.errors?.[0]?.reason ?? ''
  const code = status === 401 ? 'SIGN_IN_AGAIN' : reason === 'storageQuotaExceeded' ? 'DRIVE_FULL' : 'OTHER'
  const retry = status === 429 || status >= 500 || ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason)
  return fail(code, `Google Drive answered ${status} ${reason}`.trim(), { status, retry })
}

/** What to send next: the piece at `offset`, or, when we don't know how much Google has, the question. */
async function nextPart(disk, offset, size) {
  if (size === 0) return {}
  if (offset === undefined || offset === size) return { headers: { 'content-range': `bytes */${size}` } }
  const length = Math.min(CHUNK, size - offset)
  const { bytesRead, buffer } = await disk.read(Buffer.alloc(length), 0, length, offset)
  if (bytesRead !== length) throw fail('OTHER', 'The file got shorter while it was being uploaded')
  return { headers: { 'content-range': `bytes ${offset}-${offset + length - 1}/${size}` }, body: buffer }
}

/** onTokens(tokens) is called with every refreshed set, to be kept. waitMs is the first wait before a retry (tests shorten it). */
function createDrive({ clientId, clientSecret, tokens, onTokens, fetch = globalThis.fetch,
  apiBase = 'https://www.googleapis.com', waitMs = 1000 }) {
  const pause = n => new Promise(r => setTimeout(r, waitMs * 2 ** n * (1 + Math.random() / 4)))

  let refreshing   // shared, so two requests at once don't refresh twice
  const refresh = () => refreshing ??= (async () => {
    const fresh = await askForTokens(fetch, { clientId, clientSecret },
      { grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
    tokens = { ...tokens, ...keep(fresh) }
    await onTokens?.(tokens)
  })().finally(() => { refreshing = undefined })

  /** One signed request. A 401 gets one fresh token and a second go: the computer's clock may be wrong. */
  async function send(method, url, { headers, body } = {}) {
    for (let again = false; ; again = true) {
      if (again || !(tokens.expires_at > Date.now() + 60_000)) await refresh()
      const res = await ask(fetch, url, { method, body, headers: { ...headers, authorization: `Bearer ${tokens.access_token}` } })
      if (res.status < 400) return res
      if (res.status !== 401 || again) throw refusal(res)
    }
  }

  /** A plain API call, tried again while that can help. */
  async function api(method, route, body) {
    for (let n = 0; ; n++) {
      try {
        const res = await send(method, `${apiBase}/drive/v3/${route}`,
          body && { headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) })
        return res.body
      } catch (err) {
        if (!err.retry || n === TRIES) throw err
        await pause(n)
      }
    }
  }

  // Ids are asked for and saved BEFORE the thing is made. If the answer gets lost, making it again with the same id
  // is refused (409) instead of leaving a second copy in the person's Drive.
  const newId = async () => (await api('GET', 'files/generateIds?count=1')).ids[0]

  /** The file or folder, or null if it is in the trash, deleted, or in another account. */
  async function look(id) {
    try {
      const file = await api('GET', `files/${id}?fields=trashed,size,webViewLink`)
      return file.trashed ? null : file
    } catch (err) {
      if (err.status === 404) return null
      throw err
    }
  }

  async function makeFolder(id, name, more) {
    try { await api('POST', 'files', { id, name, mimeType: FOLDER, ...more }) } catch (err) { if (err.status !== 409) throw err }
  }

  /** "Rec to Repurpose", found by a hidden mark, so it may be renamed or moved, or come from another computer. */
  let rootId
  async function findRoot(state, save) {
    for (const id of [rootId, state.rootId]) if (id && await look(id)) return (rootId = id)
    const q = `appProperties has { key='role' and value='root' } and trashed = false and 'me' in owners`
    const { files } = await api('GET', `files?orderBy=createdTime&fields=files(id)&q=${encodeURIComponent(q)}`)
    if (files.length) return (rootId = files[0].id)
    state.rootId = await newId()
    await save()
    await makeFolder(state.rootId, ROOT_NAME, { appProperties: { role: 'root' } })
    return (rootId = state.rootId)
  }
  // One at a time: two calls uploading together must not both find nothing and both make it.
  let queue = Promise.resolve()
  const root = (state, save) => {
    const mine = queue.then(() => findRoot(state, save))
    queue = mine.catch(() => {})
    return mine
  }

  /** Sends one file. `entry` is its part of the saved state: { id, size, session, done }. */
  async function sendFile(file, name, size, parent, entry, save, progress) {
    if (entry.size !== size) delete entry.session   // an upload session is for one exact length
    entry.size = size
    const finish = async () => {
      entry.done = true
      delete entry.session
      await save()
      progress(size)
    }
    const disk = await fs.promises.open(file)
    try {
      let offset          // how much Google has; undefined = ask first (after a restart or a failure)
      let best = 0, failures = 0, restarts = 0
      while (true) {
        try {
          if (!entry.session) {
            entry.id ??= await newId()
            const res = await send('POST', `${apiBase}/upload/drive/v3/files?uploadType=resumable`, {
              headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size) },
              body: JSON.stringify({ id: entry.id, name, parents: [parent] }),
            })
            entry.session = res.headers.get('location')
            await save()
            offset = best = 0
          }
          const res = await send('PUT', entry.session, await nextPart(disk, offset, size))
          if (res.status !== 308) return await finish()
          // Google may keep less than was sent, so its own count decides where to go on. No Range = it has nothing.
          const range = /-(\d+)$/.exec(res.headers.get('range') ?? '')
          const has = range ? Number(range[1]) + 1 : 0
          const asked = offset === undefined
          offset = has
          progress(has)
          if (has > best) { best = has; failures = 0 }
          else if (!asked) throw fail('OTHER', 'Google Drive stopped taking the file', { retry: true })
        } catch (err) {
          if (err.status === 409) {   // this id exists: an earlier try got through and its answer was lost
            if (Number((await look(entry.id))?.size) === size) return await finish()
            delete entry.id
          }
          // Google: any other 4xx on a session (404 and 410 above all) means it is over. Start this one file again.
          const over = err.status === 409 || (entry.session && err.code === 'OTHER' && err.status < 500 && !err.retry)
          if (over) {
            delete entry.session
            if (restarts++ < 2) continue
          }
          if (!err.retry || failures === TRIES) throw err
          await pause(failures++)
          offset = undefined
        }
      }
    } finally {
      await disk.close()
    }
  }

  /**
   * Puts `files` (names inside `dir`) in their own folder. `state` starts as {} and is changed in place; saveState(state)
   * is called whenever it must reach the disk. Call again with the same state to go on after a restart or an error.
   * onProgress({ file, sent, total }) counts bytes over the whole call.
   */
  async function uploadCall(dir, files, { folderName, onProgress, state, saveState }) {
    const save = () => saveState(state)
    let folder = state.folderId && await look(state.folderId)
    if (!folder) {
      const parent = await root(state, save)
      state.folderId = await newId()
      state.files = {}
      await save()
      await makeFolder(state.folderId, folderName, { parents: [parent] })
      folder = await look(state.folderId)
    }
    const sizes = {}
    for (const name of files) {
      const entry = state.files[name] ??= {}
      sizes[name] = entry.done ? entry.size : (await fs.promises.stat(path.join(dir, name))).size
    }
    const total = files.reduce((sum, name) => sum + sizes[name], 0)
    let before = 0
    for (const name of files) {
      const start = before
      if (!state.files[name].done) {
        await sendFile(path.join(dir, name), name, sizes[name], state.folderId, state.files[name], save,
          sent => onProgress?.({ file: name, sent: start + sent, total }))
      }
      before += sizes[name]
    }
    return { folderId: state.folderId, folderUrl: folder.webViewLink }
  }

  async function account() {
    const { user, storageQuota } = await api('GET', 'about?fields=user(emailAddress),storageQuota(limit,usage)')
    // No limit = unlimited storage.
    const freeBytes = storageQuota?.limit ? Math.max(0, storageQuota.limit - storageQuota.usage) : null
    return { email: user.emailAddress, freeBytes }
  }

  /** Read access for one person. Google sends them its usual email with the link. */
  async function share(folderId, email) {
    await api('POST', `files/${folderId}/permissions`, { type: 'user', role: 'reader', emailAddress: email })
  }

  /** The pass for my server. It lives as long as the access token. A sign-in from before accounts existed has none. */
  async function pass() {
    if (!(tokens.expires_at > Date.now() + 60_000)) await refresh()
    if (!tokens.id_token) throw fail('SIGN_IN_AGAIN', 'This sign-in is from before there were accounts')
    return tokens.id_token
  }

  const guarded = fn => async (...args) => { try { return await fn(...args) } catch (err) { throw coded(err) } }
  return { account: guarded(account), uploadCall: guarded(uploadCall), share: guarded(share), pass: guarded(pass) }
}

module.exports = { signIn, createDrive }
