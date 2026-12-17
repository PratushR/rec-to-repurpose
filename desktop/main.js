// Rec to Repurpose: waits by the clock, records calls by itself, and files them in the coach's Google Drive.
//   electron .                        the app
//   --hidden                          don't open the window (how it starts with the computer)
//   --data <folder>                   keep settings and calls in this folder instead (tests)
//   --no-key                          behave as for a coach: with an account, even if there is a Gemini key here
//   --selftest --data <folder>        record 10 seconds, finish the files, write the result to the log, quit (0 = all well)
// The parts: lib/rules.js decides when · recorder.js records · lib/queue.js does the rest after the call · ui/ the screens.
const { app, BrowserWindow, Menu, dialog, Notification, Tray, clipboard, desktopCapturer, globalShortcut, ipcMain, nativeImage, nativeTheme,
  powerMonitor, powerSaveBlocker, safeStorage, screen, session, shell, systemPreferences } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRules } = require('./lib/rules.js')
const { createQueue } = require('./lib/queue.js')
const { finishCall } = require('./lib/finish.js')
const { createAccount, createMissed, DAY } = require('./lib/account.js')
const { transcribeCall, geminiDirect, throughServer } = require('./lib/transcribe.js')
const { signIn, createDrive } = require('./lib/drive.js')
const { CALL_APPS, callName, folderName } = require('./lib/names.js')
const { watchUsers, readCamera } = require('./lib/helpers.js')
const { icon } = require('./lib/icon.js')

const WIN = process.platform === 'win32', MAC = process.platform === 'darwin'
const STORE = !!process.windowsStore      // the Microsoft Store's copy: Windows starts it, updates it and knows its name
const arg = name => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? null : process.argv[i + 1] }
const dataFolder = arg('data') && path.resolve(arg('data'))
app.setName('Rec to Repurpose')
// Named here, so a copy run from the source and an installed one find the same settings.
app.setPath('userData', dataFolder ? path.join(dataFolder, 'settings') : path.join(app.getPath('appData'), 'Rec to Repurpose'))
if (WIN && !STORE) app.setAppUserModelId('com.contentforcoach.rec-to-repurpose')

// The Google client comes with an installed copy (keys.json, made by installer/prepare.js; Google doesn't treat a desktop app's
// as a secret). A Gemini key never does: transcripts go through my server. Who runs the app with a key of their own, from a .env
// beside the settings or in the project root, needs no account and no plan.
let built = {}
try { built = require('./keys.json') } catch {}
for (const folder of [app.getPath('userData'), path.join(__dirname, '..')]) try { process.loadEnvFile(path.join(folder, '.env')) } catch {}
const { GEMINI_API_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = { ...built, ...process.env, ...(process.argv.includes('--no-key') && { GEMINI_API_KEY: '' }) }
const SITE = 'https://contentforcoach.com', SERVER = process.env.REC_SERVER || `${SITE}/api`
const google = { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET }
const ffmpeg = app.isPackaged ? path.join(process.resourcesPath, WIN ? 'ffmpeg.exe' : 'ffmpeg') : 'ffmpeg'
const HOTKEY = MAC ? 'Command+Alt+R' : 'Control+Alt+R'
const HOUR_BYTES = 1.6e9                // an hour of call, going by the two real ones of 2026-12-16

let logFile
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`
  if (!app.isPackaged) console.log(line)
  if (logFile) fs.appendFile(logFile, line + '\n', () => {})
}

// ---------- settings ----------
let store = { setupDone: false, settings: { camera: '', microphone: '', uploadVideos: true, shareWith: '', folder: '', startWithComputer: true }, drive: null, account: null }
const storeFile = () => path.join(app.getPath('userData'), 'settings.json')
function loadStore() {
  try {
    const saved = JSON.parse(fs.readFileSync(storeFile(), 'utf8'))
    store = { ...store, ...saved, settings: { ...store.settings, ...saved.settings } }
  } catch {}
}
function saveStore() {
  fs.writeFileSync(`${storeFile()}.part`, JSON.stringify(store, null, 2))
  fs.renameSync(`${storeFile()}.part`, storeFile())
}

// ---------- Google Drive ----------
let drive = null, connecting = false
// ponytail: Electron wants the Async twins of these two calls from some later version on. Change both when upgrading it.
function keepTokens(tokens) {           // locked with the computer's own key store, so a copied file is worth nothing
  store.drive = { ...store.drive, tokens: safeStorage.encryptString(JSON.stringify(tokens)).toString('base64') }
  saveStore()
}
function openDrive(tokens) {
  const mine = drive = createDrive({ ...google, tokens, onTokens: t => { if (drive === mine) keepTokens(t) } })
  account = createAccount({
    load: () => store.account,
    save: saved => { if (drive === mine) { store.account = saved; saveStore(); push() } },
    ask: body => askServer('account', body, mine),
  })
}
async function askServer(what, body, from = drive) {
  const r = await fetch(`${SERVER}/${what}`, { method: 'POST', headers: { authorization: `Bearer ${await from.pass()}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
  const answer = await r.json()
  if (!r.ok) throw Object.assign(new Error(answer.error?.message || `HTTP ${r.status}`), { code: answer.error?.code })
  return answer
}

// ---------- free days and plan ----------
let account = null, signInAgain = false, thanks = ''
const missed = createMissed()
const plan = () => GEMINI_API_KEY ? { kind: 'own', may: true } : account ? account.plan : { kind: 'signedOut', may: false }
async function checkPlan(how) {
  if (!account || GEMINI_API_KEY) return
  try { await account.check(how); signInAgain = false } catch (e) { signInAgain = e.code === 'SIGN_IN_AGAIN'; log(`plan: ${e.code || ''} ${e.message}`); throw e } finally { push() }
}
/** Opens one of Dodo's pages in the browser, then looks every few seconds whether something changed there. */
let watching
async function atDodo(body) {
  if (!drive) throw new Error('Please sign in first.')
  const { url } = await askServer('plan', body).catch(e => { log(`plan page: ${e.code || ''} ${e.message}`); throw new Error(e.code === 'NOT_OPEN' ? e.message : 'The page didn’t open. Please try again in a minute.') })
  if (new URL(url).protocol !== 'https:') throw new Error('The page didn’t open. Please try again in a minute.')
  shell.openExternal(url)
  const end = Date.now() + 15 * 60_000
  clearTimeout(watching)
  const look = async () => {
    const before = plan()
    await checkPlan({ fresh: true }).catch(() => {})
    const now = plan()
    if (now.state === 'active' && !['active', 'failed', 'ending'].includes(before.state)) {
      thanks = now.plan
      showWindow('calls')
      push()
    }
    if (Date.now() < end) watching = setTimeout(look, 5000)
  }
  watching = setTimeout(look, 5000)
}
/** Once a minute: asks the server when there is a reason to, and says the day before that the free days end. */
function minute() {
  const a = store.account, p = plan(), ends = Math.max(p.trialEnds || 0, p.paidUntil || 0)
  if (!a || a.callAt || Date.now() - a.checkedAt > DAY / 4 || (p.kind === 'ended' && a.checkedAt < ends)) checkPlan().catch(() => {})
  if (p.kind === 'trial' && p.daysLeft === 1 && store.reminded !== p.trialEnds && !rules.state.recording) {
    store.reminded = p.trialEnds; saveStore()
    const today = new Date(p.trialEnds).toDateString() === new Date().toDateString()
    tell(`Your free trial ends ${today ? 'today' : 'tomorrow'}`, 'Choose a plan to keep your calls recording.', () => showWindow('calls'))
  }
  if (p.may && store.missed) { store.missed = 0; saveStore() }
}
const whyNot = { signedOut: 'Sign in with Google to start recording.', unchecked: 'I couldn’t check your plan for 14 days. Connect to the internet.' }
const reason = p => whyNot[p.kind] || (p.paidUntil ? 'Your plan has ended.' : 'Your free trial has ended.')
/** A call is on and may not be recorded. Said for the first three calls, then the window and the tray say it. */
function notRecording(apps) {
  if (!missed.tick(Date.now(), apps) || rules.state.pausedUntil > Date.now() || (store.missed || 0) >= 3) return
  store.missed = (store.missed || 0) + 1; saveStore()
  tell('This call isn’t being recorded', reason(plan()), () => showWindow('calls'))
}
async function connectDrive() {
  if (!GOOGLE_CLIENT_ID) throw new Error('Google Drive isn’t set up in this copy yet.')
  if (connecting) return
  connecting = true; push()
  try {
    const tokens = await signIn({ ...google, openBrowser: url => shell.openExternal(url) })
    const { email } = await createDrive({ ...google, tokens }).account()
    if (store.drive?.email !== email) store.account = null       // another person
    store.drive = { email }
    keepTokens(tokens)
    openDrive(tokens)
    await checkPlan().catch(() => { throw new Error('You’re signed in, but I can’t reach my server right now. I’ll try again by myself.') })
      .finally(() => queue.retry())
  } finally { connecting = false; push() }
}

// ---------- recording ----------
const rules = createRules()
let queue, recorderWindow, micUsers = { users: [] }, cameraUsers = { users: null }
let rec = null                           // { id, files, camera, stopCamera, info, blocker }. camera: the one being filmed, '' = none there, unset = not filming
let found = { cameras: null, microphones: null }   // null = not known yet
let work = Promise.resolve()             // start, film, stop… one after another, however fast the rules ask for them

const isReal = label => /\([0-9a-f]{4}:[0-9a-f]{4}\)$/i.test(label) || (MAC && /facetime|built-in/i.test(label))
/** The chosen camera if it is there, else the first real one: a virtual camera can be first in the list and show only a logo. */
function cameraToUse() {
  const all = found.cameras || [], wanted = store.settings.camera
  return all.includes(wanted) ? wanted : all.find(isReal) || all[0] || ''
}
const inRecorder = (fn, ...args) => recorderWindow.webContents.executeJavaScript(`${fn}(${args.map(a => JSON.stringify(a)).join()})`, true)   // true = "as if clicked": needed for the screen

async function nameOf(program) {
  const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } }).catch(() => [])
  return callName(program, windows.map(w => w.name))
}
function freeFolder(title, startedAt) {
  const name = folderName(title, new Date(startedAt))
  for (let n = 1; ; n++) if (!fs.existsSync(queue.dirOf(n > 1 ? `${name} (${n})` : name))) return n > 1 ? `${name} (${n})` : name
}
async function startRecording(program, test) {
  const startedAt = Date.now(), title = test ? 'Test' : await nameOf(program), id = freeFolder(title, startedAt)
  queue.add(id, { title, startedAt, stage: 'recording', cuts: [], ...(test && { test: true }) })
  rec = { id, files: {}, info: { streams: {} }, blocker: powerSaveBlocker.start('prevent-app-suspension') }
  // A web page may get its title only after it has the microphone, so an unknown one is looked up again.
  const mine = rec
  if (title === 'Browser call') setTimeout(async () => { mine.title = await nameOf(program) }, 20_000)
  const streams = await inRecorder('start', { microphone: store.settings.microphone })
  log(`recording ${id}: ${JSON.stringify(streams)}`)
  const lost = { screen: 'the screen', mic: 'your microphone', others: 'the other side’s sound' }
  const missing = Object.keys(lost).filter(k => streams[k] !== 'ok')
  // Said while the call is still on, when something can be done about it.
  if (missing.length === 3) tell('Recording didn’t start', 'I can’t reach the screen or the microphone. Restart the app and try again.')
  else if (missing.length) tell(`I can’t record ${missing.map(k => lost[k]).join(' or ')}`, 'The rest of this call is being recorded.')
}
function film() {
  const label = rec.camera = cameraToUse()
  if (!label) return log('no camera')
  if (WIN) rec.stopCamera = readCamera(label, jpeg => recorderWindow.webContents.send('picture', jpeg), log)
  else return inRecorder('film', label).catch(e => log(`camera: ${e.message}`))
}
/** The camera was unplugged mid-call: go on with another one, in the same file. With none left, wait for one to appear. */
function followCamera() {
  const lost = () => rec?.camera !== undefined && found.cameras && !found.cameras.includes(rec.camera) && cameraToUse()
  if (lost()) work = work.then(async () => { if (lost()) { log(`camera gone: ${rec.camera || 'none'}`); await unfilm(); await film() } }).catch(e => log(`next camera: ${e.message}`))
}
async function unfilm() {
  delete rec.camera
  if (WIN) { await rec.stopCamera?.(); rec.stopCamera = null } else await inRecorder('unfilm')
}
async function endRecording(keep, until = 0) {
  const { files, blocker, title } = rec
  let { id } = rec
  const info = await inRecorder('stop').catch(e => { log(`stopping: ${e.message}`); return rec.info })
  await Promise.all(Object.values(files).map(f => new Promise(done => f.end(done))))
  saveSession(info)
  powerSaveBlocker.stop(blocker)
  rec = null
  if (!keep) { log(`thrown away ${id}`); return queue.remove(id) }
  const { startedAt, test } = queue.get(id)
  if (!test && account) { account.called(); checkPlan().catch(() => {}) }       // the free days begin with the first real call
  if (title && title !== queue.get(id).title) {
    const better = freeFolder(title, startedAt)
    try { queue.rename(id, better); id = better; queue.get(id).title = title } catch (e) { log(`renaming: ${e.message}`) }
  }
  queue.set(id, { stage: 'finish', until, seconds: Math.round(((until || Date.now()) - startedAt) / 1000) })
  log(`saved ${id}`)
  queue.kick()
}
function saveSession(info) {
  rec.info = info
  fs.writeFileSync(path.join(queue.dirOf(rec.id), 'session.json'), JSON.stringify({
    app: `rec-to-repurpose ${app.getVersion()}`, electron: process.versions.electron, chrome: process.versions.chrome,
    os: `${os.type()} ${os.release()}`, startedAt: queue.get(rec.id).startedAt, ...info,
  }, null, 2))
}

const DO = {
  start: a => startRecording(a.app, a.test), film, unfilm,
  cut: a => queue.set(rec.id, { cuts: [...queue.get(rec.id).cuts, { from: a.from, to: a.to }] }),
  stop: a => endRecording(true, a.until), discard: () => endRecording(false),
}
/** Does what the rules say, in order. A step that fails is written down and never stops the ones after it. */
function act(actions) {
  for (const a of actions) work = work.then(() => DO[a.do](a)).catch(e => log(`${a.do} failed: ${e.stack || e}`)).then(push)
  if (actions.length) push()
  return work
}
function tick() {
  const apps = (micUsers.users || []).filter(u => CALL_APPS.test(u))
  // Windows names the app that uses the camera, even while we read it too. A Mac only says that somebody does, and once we
  // film that is us: so there filming waits for the call's camera, but can't see it go off again.
  // null = can't be known (the helper is missing): then the camera is filmed all along.
  const camera = cameraUsers.users && (WIN ? cameraUsers.users.some(u => CALL_APPS.test(u)) : rules.state.camera === 'on' || cameraUsers.users.length > 0)
  if (!store.setupDone) return           // nobody has promised yet to tell people they are recorded
  // A call that is already being recorded is recorded to its end.
  if (!plan().may && !rules.state.recording) return notRecording(apps)
  const before = rules.state.camera
  act(rules.tick(Date.now(), apps, camera))
  if (rules.state.camera !== before) push()
}
const record = () => plan().may ? act(rules.record(Date.now())) : (showWindow('calls'), tell('I can’t record right now', reason(plan())))
async function testRecording() {
  if (rules.state.recording) throw new Error('A call is being recorded right now.')
  act(rules.record(Date.now()).map(a => ({ ...a, test: true })))
  setTimeout(() => act(rules.stop(Date.now())), 10_000)
}

/** Proves on any computer that this copy can record and finish. A computer without a camera or microphone still passes. */
async function selftest() {
  await testRecording()
  await new Promise(r => setTimeout(r, 12_000))
  await work
  const [id] = fs.readdirSync(queue.dirOf(''))
  for (let i = 0; i < 60 && !['done', 'failed'].includes(queue.get(id)?.stage); i++) await new Promise(r => setTimeout(r, 1000))
  const call = queue.get(id), streams = JSON.parse(fs.readFileSync(path.join(queue.dirOf(id), 'session.json'), 'utf8')).streams
  log(`selftest: ${JSON.stringify({ stage: call.stage, seconds: call.seconds, files: call.files,
    errors: Object.fromEntries(Object.entries(streams).filter(([, s]) => s.error).map(([k, s]) => [k, s.error])),
    callDetection: micUsers.users !== null, cameraDetection: cameraUsers.users !== null, google: !!GOOGLE_CLIENT_ID })}`)
  const well = call.stage === 'done' && call.files.includes('screen.mp4') && call.seconds >= 8 && micUsers.users !== null
  setTimeout(() => app.exit(well ? 0 : 1), 500)     // the log's last line is still on its way to the disk
}

// ---------- what the screens show ----------
let freeHours = Infinity
async function checkDisk() {
  try { const s = await fs.promises.statfs(queue.dirOf('')); freeHours = s.bavail * s.bsize / HOUR_BYTES } catch {}
  push()
}
function warnings() {
  const list = [], add = (id, title, text, button = null) => list.push({ id, title, text, button })
  const { camera, microphone } = store.settings
  if (micUsers.users === null) add('helper', 'I can’t notice calls right now', 'Use Record now until this is fixed. Restarting the computer may help.')
  if (camera && found.cameras && !found.cameras.includes(camera)) add('camera', 'Your webcam isn’t plugged in', found.cameras.length ? 'I’ll use another one until it’s back.' : 'I’ll record without a camera until it’s back.')
  if (microphone && found.microphones && !found.microphones.includes(microphone)) add('microphone', 'Your microphone isn’t plugged in', 'I’ll use the computer’s default until it’s back.')
  const n = queue.waiting, safe = `${n} ${n === 1 ? 'call is' : 'calls are'} safe on this computer.`
  if (n && queue.problem === 'DRIVE_FULL') add('full', 'Your Google Drive is full', `${safe} They upload when there’s room.`)
  if (n && queue.problem === 'FOLDER') add('folder', 'I can’t reach your folder', `${safe} They go to ${path.basename(store.settings.folder)} when it’s back.`, { label: 'Choose another folder', do: 'chooseFolder' })
  if (n && queue.problem === 'OFFLINE') add('offline', 'No internet', `${safe} They upload when you’re back online.`)
  if ((queue.problem === 'SIGN_IN_AGAIN' || signInAgain) && plan().kind !== 'signedOut') add('signin', 'Google Drive needs you to sign in again', n ? safe : 'It takes a minute.', { label: 'Connect', do: 'connectDrive' })
  const p = plan()
  if (p.may && p.state === 'failed') add('payment', 'Your payment didn’t go through', `I keep recording until ${new Date(p.paidUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}. Change your card so nothing is missed.`, { label: 'Change card', do: 'changeCard' })
  if (freeHours < 3) {
    add('disk', freeHours < 1 ? 'Less than an hour of recording left' : `About ${Math.floor(freeHours)} ${freeHours < 2 ? 'hour' : 'hours'} of recording left`,
      `This computer has ${(freeHours * HOUR_BYTES / 1e9).toFixed(1)} GB free.`, queue.deletable ? { label: drive ? 'Delete calls already in Drive' : 'Delete calls already in your folder', do: 'deleteUploaded' } : null)
  }
  return list
}
function state() {
  const s = rules.state
  return {
    platform: process.platform, version: app.getVersion(), setupDone: store.setupDone, settings: store.settings,
    permissions: MAC ? Object.fromEntries(['microphone', 'camera', 'screen'].map(k => [k, systemPreferences.getMediaAccessStatus(k)])) : null,
    drive: { available: !!GOOGLE_CLIENT_ID, connected: !!drive, connecting, email: store.drive?.email || '' },
    plan: plan(), thanks,
    recording: s.recording ? { app: rec ? queue.get(rec.id)?.title : callName(s.app), since: s.since, camera: s.camera, manual: !s.app } : null,
    pausedUntil: !s.recording && s.pausedUntil > Date.now() ? s.pausedUntil : 0,
    calls: queue.list(), warnings: warnings(),
  }
}
const told = new Set()                   // each problem is said once, until it is gone and comes back
function tell(title, body, onClick) {
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body, icon: icon(64, '#15181b') })
  if (onClick) n.on('click', onClick)
  n.show()
}
let pushing = false
/** Sends the state to the window, the pill and the tray. Many changes in one moment become one. */
function push() {
  if (pushing || !queue) return
  pushing = true
  setImmediate(() => {
    pushing = false
    const s = state()
    for (const w of [mainWindow, pill]) if (w && !w.isDestroyed()) w.webContents.send('state', s)
    showPill(!!s.recording)
    updateTray(s)
    const ids = s.warnings.map(w => w.id)
    for (const id of told) if (!ids.includes(id)) told.delete(id)
    for (const w of s.warnings) if (w.id !== 'offline' && !told.has(w.id)) { told.add(w.id); tell(w.title, w.text) }
  })
}

// ---------- window, pill, icon by the clock ----------
let mainWindow, pill, tray, quitting = false, stopPreview = null
const page = more => ({ preload: path.join(__dirname, 'preload.js'), ...more })
function showWindow(view) {
  if (!mainWindow) {
    mainWindow = new BrowserWindow({
      width: 420, height: 640, minWidth: 380, minHeight: 520, useContentSize: true, maximizable: false, fullscreenable: false, show: false,
      title: 'Rec to Repurpose', icon: icon(64, '#15181b'), autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#16191c' : '#ffffff', webPreferences: page(),
    })
    mainWindow.loadFile(path.join(__dirname, 'ui', 'app.html'))
    mainWindow.once('ready-to-show', () => mainWindow.show())
    mainWindow.on('close', e => { if (!quitting) { e.preventDefault(); mainWindow.hide() } })
    mainWindow.on('hide', () => { preview(null); thanks = '' })
    mainWindow.on('focus', push)           // back from the Mac's settings: a permission may have been given
  } else { mainWindow.show(); mainWindow.focus() }
  if (view) mainWindow.webContents.isLoading() ? mainWindow.webContents.once('did-finish-load', () => mainWindow.webContents.send('show', view)) : mainWindow.webContents.send('show', view)
}
function preview(label) {
  stopPreview?.()
  stopPreview = label !== null && WIN ? readCamera(label || cameraToUse(), jpeg => mainWindow.webContents.send('picture', jpeg), () => {}) : null
}
function showPill(on) {
  if (!on) { pill?.destroy(); pill = null; return }
  if (pill) return
  const { workArea: a } = screen.getPrimaryDisplay(), width = 260, height = 52
  pill = new BrowserWindow({
    x: a.x + a.width - width - 12, y: a.y + a.height - height - 12, width, height, frame: false, transparent: true, hasShadow: false, resizable: false,
    minimizable: false, maximizable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true, show: false, webPreferences: page(),
  })
  pill.setAlwaysOnTop(true, 'screen-saver')
  pill.setContentProtection(true)       // not in the recording, and not on a shared screen
  pill.on('system-context-menu', e => e.preventDefault())     // Windows' own menu on a right click: move, size, close
  pill.loadFile(path.join(__dirname, 'ui', 'pill.html'))
  const mine = pill
  pill.once('ready-to-show', () => { if (!mine.isDestroyed()) mine.showInactive() })
}
function pillMenu() {
  Menu.buildFromTemplate([
    { label: 'Stop and keep', click: () => act(rules.stop(Date.now())) },
    { label: 'Don’t record this one', click: () => act(rules.skip(Date.now())) },
  ]).popup({ window: pill })
}
function pauseUntilTomorrow() {
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(4, 0, 0, 0)
  rules.pause(d.getTime()); push()
}
let trayShows = ''
function updateTray(s) {
  const now = s.recording ? 'recording' : !s.plan.may && s.setupDone ? 'stopped' : s.pausedUntil ? 'paused' : 'waiting'
  const look = `${now} ${s.plan.kind} ${nativeTheme.shouldUseDarkColors}`
  if (look === trayShows) return
  trayShows = look
  const plain = icon(32, nativeTheme.shouldUseDarkColors ? '#f0f2f3' : '#15181b')
  if (MAC) plain.setTemplateImage(true)
  tray.setImage(now === 'recording' ? icon(32, '#d92d20') : plain)
  const says = { recording: 'Recording', paused: 'Paused until tomorrow', waiting: 'Waiting for a call',
    stopped: s.plan.kind === 'ended' ? `Not recording: ${s.plan.paidUntil ? 'plan' : 'trial'} ended` : 'Not recording' }[now]
  tray.setToolTip(`Rec to Repurpose: ${says.toLowerCase()}`)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: says, enabled: false }, { type: 'separator' },
    now === 'stopped' ? (s.plan.kind === 'ended' ? { label: 'Choose a plan', click: () => ACTIONS.seePlans() } : { label: 'Open', click: () => showWindow('calls') })
      : now === 'recording' ? { label: 'Stop and keep', accelerator: HOTKEY, registerAccelerator: false, click: () => act(rules.stop(Date.now())) }
      : { label: 'Record now', accelerator: HOTKEY, registerAccelerator: false, click: record },
    { label: 'Calls', click: () => showWindow('calls') }, { label: 'Settings', click: () => showWindow('settings') }, { type: 'separator' },
    now === 'paused' ? { label: 'Stop pausing', click: () => { rules.pause(0); push() } } : { label: 'Pause until tomorrow', enabled: now === 'waiting', click: pauseUntilTomorrow },
    { label: 'Quit', click: () => app.quit() },
  ]))
}

// ---------- what the screens ask for ----------
const ACTIONS = {
  settings(change) {
    for (const [k, v] of Object.entries(change)) {
      if (k === 'folder' && v !== '') continue           // a folder is only ever chosen in the system's own window, below
      if (k in store.settings && typeof v === typeof store.settings[k]) store.settings[k] = v
    }
    saveStore(); startWithComputer()
  },
  async chooseFolder() {
    const { filePaths: [folder] } = await dialog.showOpenDialog(mainWindow, { title: 'Where should calls be saved?', defaultPath: store.settings.folder || app.getPath('home'), properties: ['openDirectory', 'createDirectory'] })
    if (!folder) return
    if (path.resolve(folder).startsWith(path.resolve(queue.dirOf('')))) throw new Error('That is my own folder. Please choose another one.')
    store.settings.folder = folder
    saveStore(); queue.retry()
  },
  finishSetup() { store.setupDone = true; saveStore(); startWithComputer() },
  connectDrive, checkPlan, preview, record,
  seePlans: () => plan().canPay ? showWindow('plans') : shell.openExternal(`${SITE}/#pricing`),       // until paying is open
  choosePlan: which => atDodo({ plan: which === 'monthly' ? 'monthly' : 'yearly' }), changeCard: () => atDodo({ card: true }),
  async stopPlan(stop) {
    if (!drive) throw new Error('Please sign in first.')
    const { state } = await askServer('plan', { stop: stop === true }).catch(e => { log(`stopping the plan: ${e.code || ''} ${e.message}`); throw new Error('That didn’t work, so nothing has changed. Please try again in a minute.') })
    log(`plan: ${state}`)
    await checkPlan().catch(() => {})
  },
  writeToMe: () => shell.openExternal('mailto:hello@contentforcoach.com'),
  readPage: name => { if (['terms', 'privacy'].includes(name)) shell.openExternal(`${SITE}/${name}`) },
   testRecording, pillMenu,
  stop: () => { act(rules.stop(Date.now())) },
  resume: () => rules.pause(0),
  close: () => mainWindow.hide(),
  copy: text => clipboard.writeText(String(text)),
  deleteUploaded: () => { queue.tidy(true); checkDisk() },
  openCall(id) {
    const call = queue.get(id)
    if (call?.folderUrl?.startsWith('https://drive.google.com/')) shell.openExternal(call.folderUrl)
    else if (call) shell.openPath(call.savedIn && fs.existsSync(call.savedIn) ? call.savedIn : queue.dirOf(id))
  },
  async permission(kind) {
    if (kind !== 'screen' && await systemPreferences.askForMediaAccess(kind)) return
    // Asking for the screen once is what puts the app into the Mac's list, where the person can then switch it on.
    if (kind === 'screen') await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => {})
    const pane = { microphone: 'Privacy_Microphone', camera: 'Privacy_Camera', screen: 'Privacy_ScreenCapture' }[kind]
    if (pane) shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`)
  },
}
// Only an installed copy: in development this would start a bare electron.exe with Windows. The Store's copy can't write that
// entry: its package always starts it (installer/store-manifest.xml), and notWanted() ends it again when that is switched off.
function startWithComputer() { if (app.isPackaged && !STORE) app.setLoginItemSettings({ openAtLogin: store.setupDone && store.settings.startWithComputer, args: ['--hidden'] }) }
const notWanted = () => STORE && process.argv.includes('--hidden') && !(store.setupDone && store.settings.startWithComputer)

function listen() {
  const ours = e => e.senderFrame?.url.startsWith('file://')
  ipcMain.handle('get', e => ours(e) ? state() : null)
  ipcMain.handle('do', async (e, name, value) => {
    if (!ours(e) || !Object.hasOwn(ACTIONS, name)) return { error: 'Unknown request' }
    try { await ACTIONS[name](value); push(); return {} } catch (err) { log(`${name}: ${err.code || ''} ${err.message}`); return { error: err.message } }
  })
  ipcMain.on('chunk', (_e, name, ext, buf) => {
    if (!rec || !/^(screen|camera|mic|others)$/.test(name) || !/^(mkv|webm)$/.test(ext)) return
    rec.files[name] ||= fs.createWriteStream(path.join(queue.dirOf(rec.id), `${name}.${ext}`)).on('error', err => log(`writing ${name}: ${err.message}`))
    rec.files[name].write(Buffer.from(buf))
  })
  ipcMain.on('info', (_e, info) => { if (rec) saveSession(info) })
  ipcMain.on('devices', (_e, list) => { found = list; log(`cameras: ${list.cameras.join(', ')} · microphones: ${list.microphones.length}`); followCamera(); push() })
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => showWindow())
  app.on('activate', () => showWindow())
  app.on('window-all-closed', () => {})     // it lives by the clock, not in a window
  let saved = false
  app.on('before-quit', e => {
    quitting = true
    if (saved || !rules.state.recording) return
    e.preventDefault()                      // the call being recorded is kept; its files are finished at the next start
    act(rules.stop(Date.now())).then(() => { saved = true; app.quit() })
  })
  app.whenReady().then(async () => {
    if (MAC) app.dock.hide()
    logFile = path.join(app.getPath('userData'), 'log.txt')
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5e6) fs.renameSync(logFile, `${logFile}.old`)
    loadStore()
    if (notWanted()) return app.quit()
    if (store.drive?.tokens && GOOGLE_CLIENT_ID) {
      try { openDrive(JSON.parse(safeStorage.decryptString(Buffer.from(store.drive.tokens, 'base64')))) } catch (e) { log(`saved sign-in can't be read: ${e.message}`) }
    }
    queue = createQueue({
      folder: dataFolder ? path.join(dataFolder, 'calls') : path.join(app.getPath('videos'), 'Rec to Repurpose'),
      finish: (dir, o) => finishCall(dir, { ffmpeg, onProgress: o.onProgress, cuts: { camera: o.cuts }, until: o.until }),
      transcribe: (dir, o) => transcribeCall(dir, { ffmpeg, onProgress: o.onProgress, send: GEMINI_API_KEY ? geminiDirect(GEMINI_API_KEY)
        : throughServer(SERVER, async () => { if (!drive) throw Object.assign(new Error('not signed in'), { code: 'SIGN_IN_AGAIN' }); return drive.pass() }) }),
      drive: () => drive, settings: () => store.settings, onCall: () => rules.state.recording, onChange: push, log,
    })
    queue.load()
    tray = new Tray(icon(32, '#15181b'))
    tray.on('click', () => showWindow('calls'))
    listen()
    // ponytail: the screen the mouse is on when the call starts, because "Join" was just clicked there. Wrong when a call
    // is joined from the keyboard or moved to another screen later. Better: ask Windows where the call's window is.
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
        const here = String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id)
        callback({ video: sources.find(s => s.display_id === here) || sources[0], ...(request.audioRequested && { audio: 'loopback' }) })
      }).catch(e => { log(`screen: ${e.message}`); callback({}) })
    })
    recorderWindow = new BrowserWindow({ show: false, webPreferences: page({ backgroundThrottling: false }) })
    await recorderWindow.loadFile(path.join(__dirname, 'recorder.html'))
    micUsers = watchUsers('mic', log)
    cameraUsers = watchUsers('cam', log)
    if (!globalShortcut.register(HOTKEY, () => rules.state.recording ? act(rules.stop(Date.now())) : record())) log('the hotkey is taken by another program')
    nativeTheme.on('updated', push)
    powerMonitor.on('resume', () => queue.retry())
    setInterval(tick, 1000)
    setInterval(checkDisk, 5 * 60_000)
    checkDisk()
    setInterval(minute, 60_000)
    minute()
    checkPlan().catch(() => {})            // at every start: something may have been paid or cancelled since
    queue.kick()
    const testing = process.argv.includes('--selftest')
    if (!testing && (!store.setupDone || !process.argv.includes('--hidden'))) showWindow()
    log(`ready. Drive ${drive ? 'connected' : 'not connected'}, plan ${plan().kind}`)
    if (testing) await selftest()
  }).catch(e => { log(e.stack); app.exit(1) })
}
