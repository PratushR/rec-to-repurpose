// What happens to a call after it ends: finish the files, write the transcript, put them in Google Drive and/or a folder
// of the coach's choice (Dropbox, MEGA and the like keep such a folder in step with their cloud), and a week later delete
// our own copy. One call at a time, oldest first. Everything it knows about a call is in
// call.json in the call's own folder, so it goes on where it was after a restart, sleep or days offline.
//   stage: recording → finish → transcribe → upload → done       (failed: the files could not be finished)
const fs = require('node:fs')
const path = require('node:path')

const KEEP_MS = 7 * 24 * 3600_000     // the copy on the computer, after it is in Drive (Pratush, 2026-12-16)
const SOON = 60_000, LATER = 10 * 60_000
const VIDEO = /\.mp4$/
const RAW = { 'screen.mp4': /^screen\.(mkv|webm)$/, 'camera.mp4': /^camera\.(mkv|webm)$/, 'mic.m4a': /^mic\.webm$/, 'others.m4a': /^others\.webm$/ }

/**
 * finish(dir, { cuts, onProgress }), transcribe(dir, { onProgress }) or null when this copy can't,
 * drive() → lib/drive.js or null when not signed in, settings() → { uploadVideos, shareWith, folder },
 * onCall() → true while a call is being recorded: then nothing new starts and an upload steps aside.
 */
function createQueue({ folder, finish, transcribe, drive, settings, onCall, onChange = () => {}, log = () => {}, now = Date.now }) {
  const calls = new Map()     // folder name → what call.json says
  let active = null           // { id, percent }
  let problem = ''            // why calls stand still: OFFLINE, DRIVE_FULL, SIGN_IN_AGAIN, FOLDER (it can't be written to) or ''
  let running = false, timer

  const dirOf = id => path.join(folder, id)
  function save(id) {
    const file = path.join(dirOf(id), 'call.json')
    fs.writeFileSync(`${file}.part`, JSON.stringify(calls.get(id), null, 2))
    fs.renameSync(`${file}.part`, file)
    onChange()
  }
  const set = (id, change) => { Object.assign(calls.get(id), change); save(id) }

  function load() {
    fs.mkdirSync(folder, { recursive: true })
    for (const id of fs.readdirSync(folder)) {
      let call
      try { call = JSON.parse(fs.readFileSync(path.join(dirOf(id), 'call.json'), 'utf8')) } catch { continue }   // not one of ours
      calls.set(id, { ...call, retryAt: 0 })
      // The app was killed in the middle of a call. What is on the disk is good up to the last second.
      if (call.stage === 'recording') set(id, { stage: 'finish' })
    }
  }

  async function doFinish(id, call) {
    const { files, durationSeconds } = await finish(dirOf(id), { cuts: call.cuts, until: call.until, onProgress: p => step(id, p * 100) })
    set(id, { files, seconds: Math.round(durationSeconds), stage: call.test ? 'done' : 'transcribe', tries: 0 })
    // The raw camera file still holds the minutes that were cut, so raw files go as soon as the finished one is there.
    for (const name of fs.readdirSync(dirOf(id))) if (files.some(f => RAW[f]?.test(name))) fs.rmSync(path.join(dirOf(id), name), { force: true })
  }

  async function doTranscribe(id, call) {
    if (!transcribe) return set(id, { stage: 'upload', note: 'No transcript' })
    const { files } = await transcribe(dirOf(id), { onProgress: p => step(id, p.done / p.total * 100) })
    set(id, { files: [...new Set([...call.files, ...files])], stage: 'upload', tries: 0 })
  }

  const toFolder = c => !!settings().folder && !c.saved
  const toDrive = c => !!drive() && !c.uploaded

  /** To the folder first: it is quick, and it works offline. One that fails doesn't keep the call from the other. */
  async function doUpload(id, call) {
    const { uploadVideos, shareWith, folder: chosen } = settings()
    const files = call.files.filter(f => uploadVideos || !VIDEO.test(f))
    let failed = null
    if (toFolder(call)) await copyTo(path.join(chosen, id), id, files).then(() => set(id, { saved: files, savedIn: path.join(chosen, id) }), e => { failed = e })
    if (toDrive(call) && problem !== 'SIGN_IN_AGAIN') await sendToDrive(id, call, files, shareWith)
    if (failed) throw Object.assign(new Error(`the chosen folder: ${failed.message}`), { code: 'FOLDER' })
    if (!toDrive(call)) set(id, { stage: 'done', deliveredAt: now(), tries: 0 })
  }

  async function copyTo(to, id, files) {
    if (!fs.existsSync(settings().folder)) throw new Error('it is not there')     // a disk that was unplugged: don't make the folder anew
    await fs.promises.mkdir(to, { recursive: true })
    for (const f of files) {
      await fs.promises.copyFile(path.join(dirOf(id), f), path.join(to, `${f}.part`))
      await fs.promises.rename(path.join(to, `${f}.part`), path.join(to, f))
    }
  }

  async function sendToDrive(id, call, files, shareWith) {
    const target = drive()
    call.drive ||= {}
    const { folderId, folderUrl } = await target.uploadCall(dirOf(id), files, {
      folderName: id, state: call.drive, saveState: () => save(id),
      onProgress: p => {
        // A call has started: its picture and sound need the line more. Google keeps what it has, so this goes on later.
        if (onCall()) throw Object.assign(new Error('stepping aside for a call'), { code: 'OFFLINE', aside: true })
        step(id, p.sent / p.total * 100)
      },
    })
    set(id, { folderUrl, uploaded: files })
    if (shareWith) await target.share(folderId, shareWith).catch(e => log(`sharing ${id}: ${e.message}`))
  }

  function step(id, percent) {
    const p = Math.floor(percent)
    if (active?.id === id && active.percent === p) return
    active = { id, percent: p }
    onChange()
  }

  function onError(id, call, e) {
    const tries = (call.tries || 0) + 1
    log(`${call.stage} ${id}: ${e.code || ''} ${e.message}`)
    if (e.aside) return set(id, { retryAt: now() })
    if (call.stage === 'finish') return set(id, tries < 2 ? { tries } : { stage: 'failed', note: 'Files could not be finished' })
    if (call.stage === 'transcribe') {
      const none = { HOURS_USED: 'No transcript: monthly hours used', PLAN_ENDED: 'No transcript: no plan' }[e.code]
      if (none) return set(id, { stage: 'upload', note: none, tries: 0 })
      if (e.code === 'SIGN_IN_AGAIN') problem = e.code
      if (['LATER', 'OFFLINE', 'SIGN_IN_AGAIN'].includes(e.code)) return set(id, { retryAt: now() + SOON })
      return set(id, tries < 3 ? { tries, retryAt: now() + SOON } : { stage: 'upload', note: 'No transcript', tries: 0 })
    }
    if (e.code === 'OFFLINE' || e.code === 'DRIVE_FULL' || e.code === 'SIGN_IN_AGAIN' || e.code === 'FOLDER') problem = e.code
    set(id, { tries, retryAt: now() + (e.code === 'OFFLINE' ? SOON : LATER) })
  }

  const WORK = { finish: doFinish, transcribe: doTranscribe, upload: doUpload }
  /** The oldest call with something to do now. The last stage needs a sign-in or a folder; the rest doesn't. */
  function next() {
    return [...calls].sort((a, b) => a[1].startedAt - b[1].startedAt)
      .find(([, c]) => WORK[c.stage] && (c.retryAt || 0) <= now() && (c.stage !== 'upload' || toFolder(c) || (toDrive(c) && problem !== 'SIGN_IN_AGAIN')))
  }

  async function kick() {
    if (running) return
    running = true
    clearTimeout(timer)
    for (let job; !onCall() && (job = next());) {
      const [id, call] = job
      active = { id, percent: null }
      onChange()
      const stage = call.stage
      try {
        await WORK[stage](id, call)
        if (stage === 'upload') problem = ''
      } catch (e) { onError(id, call, e) }
      active = null
      onChange()
    }
    running = false
    tidy()
    timer = setTimeout(kick, SOON)
    timer.unref?.()
  }

  /** Deletes only what is in Drive or the chosen folder: a video that is in neither is the only copy there is. */
  function tidy(all = false) {
    for (const [id, c] of calls) {
      if (c.stage !== 'done' || c.gone || !c.deliveredAt || (!all && now() - c.deliveredAt < KEEP_MS)) continue
      for (const f of [...c.uploaded || [], ...c.saved || []]) fs.rmSync(path.join(dirOf(id), f), { force: true })
      set(id, { gone: true })
    }
  }

  const statusOf = (id, c) => c.stage === 'recording' ? 'recording'
    : c.stage === 'failed' ? 'failed'
    : c.stage === 'done' ? (c.uploaded ? 'inDrive' : c.saved ? 'inFolder' : 'onComputer')
    : active?.id === id ? { finish: 'finishing', transcribe: 'transcribing', upload: 'uploading' }[c.stage]
    : c.stage === 'upload' && !drive() && !settings().folder ? 'onComputer' : 'waiting'

  return {
    load, kick, tidy, dirOf,
    add(id, call) { calls.set(id, call); fs.mkdirSync(dirOf(id), { recursive: true }); save(id) },
    set,
    get: id => calls.get(id),
    /** A better name turned up after the recording began. */
    rename(id, to) { fs.renameSync(dirOf(id), dirOf(to)); calls.set(to, calls.get(id)); calls.delete(id) },
    /** "Don't record this one": nothing of it stays. */
    remove(id) { calls.delete(id); fs.rmSync(dirOf(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); onChange() },
    /** Signed in again, room made, or back online: try everything now. */
    retry() { problem = ''; for (const c of calls.values()) c.retryAt = 0; kick() },
    get problem() { return problem },
    get waiting() { return [...calls.values()].filter(c => c.stage === 'upload').length },
    get deletable() { return [...calls.values()].some(c => c.stage === 'done' && c.deliveredAt && !c.gone) },
    list: () => [...calls].sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, 50).map(([id, c]) => ({
      id, title: c.title, startedAt: c.startedAt, seconds: c.seconds || 0, status: statusOf(id, c),
      percent: active?.id === id ? active.percent : null, note: c.note || '',
    })),
  }
}

module.exports = { createQueue }
