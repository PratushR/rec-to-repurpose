// The app's one window. Everything it shows comes from window.app (preload.js): a State object, pushed whole on every change.
// paint() may run at any moment, so it only touches what differs: focus, typing and an open list survive it.
// Text from the State goes in as text, never as HTML.
const VIRTUAL = /virtual|obs|smart connect|snap|manycam/i
const USB_IDS = /\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i   // "720p HD Camera (2b7e:b563)"
const QUIET = -45, LOUD = -15   // dB at the two ends of the level bar. Measured: a quiet room -42, speech on a laptop's own mic -35
const NO_PICTURE = 4000
const STATUS = {   // what a call's row says on the right: words, colour, icon
  recording: ['Recording', 'r'], finishing: ['Finishing files'], transcribing: ['Writing transcript'], uploading: ['Uploading'],
  waiting: ['Waiting', 'y', 'warn'], inDrive: ['In Drive', 'g', 'check'], inFolder: ['In your folder', 'g', 'check'], onComputer: ['On this computer'], failed: ['Problem', 'y', 'warn'],
}

const $ = id => document.getElementById(id)
let state = null
let view = ''              // id of the <main> on screen
let asked = 'calls'        // the everyday view the app last asked for
let sharing = false        // the share switch is on, but no email is saved yet
let mailShown = null
let stopping = false       // "Stop on 24 Dec?" is open
let devices = null         // from enumerateDevices, once known

const text = (el, words) => { if (el.textContent !== words) el.textContent = words }   // the same words again would be read aloud again
const steps = () => ['promise', ...(state.platform === 'darwin' ? ['mac'] : []), 'devices', 'drive', 'set']

// ---------- wording ----------
const shortName = label => label.replace(USB_IDS, '')

function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), two = n => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

const day = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(new Date(ms).getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })

/** The "Your plan" row in Settings: its words, the button beside them, and what that does. The ones below are in paint(). */
function planRow({ kind, plan, state, trialEnds, paidUntil, renews }) {
  const name = plan === 'yearly' ? 'Yearly' : 'Monthly'
  if (kind === 'paid') {
    return { active: [`${name}, renews ${day(renews)}`, ''], ending: [`Runs until ${day(paidUntil)}, then stops`, ''],
      cancelled: [`Runs until ${day(paidUntil)}, then stops`, 'Choose a plan', 'seePlans'], failed: ['Your payment didn’t go through', ''] }[state] || [`Free until ${day(paidUntil)}`, '']
  }
  return {
    own: ['Your own Gemini key, so no plan is needed', ''], signedOut: ['Sign in with Google first', ''], before: ['7 days free, from your first call', 'See plans', 'seePlans'],
    trial: [`Free until ${day(trialEnds)}`, 'See plans', 'seePlans'], ended: [`Your ${paidUntil ? 'plan' : 'free trial'} has ended`, 'Choose a plan', 'seePlans'],
  }[kind] || ['I couldn’t check your plan', 'Check again', 'checkPlan']
}

/** The card when calls may not be recorded: title, text, button, what the button does. */
const stopped = ({ kind, paidUntil }) => ({
  signedOut: ['Sign in to start recording', 'Calls aren’t recorded yet', 'Sign in', 'connectDrive'],
  unchecked: ['I couldn’t check your plan', 'Connect to the internet to go on', 'Check again', 'checkPlan'],
}[kind] || [`Your ${paidUntil ? 'plan' : 'free trial'} has ended`, 'New calls aren’t recorded', 'Choose a plan', 'seePlans'])

function howLong(seconds) {
  if (seconds < 60) return `${Math.round(seconds)} sec`
  const min = Math.round(seconds / 60), h = Math.floor(min / 60)
  return [h && `${h} h`, min % 60 && `${min % 60} min`].filter(Boolean).join(' ')
}

function when(ms, now = Date.now()) {
  const d = new Date(ms), midnight = t => new Date(t).setHours(0, 0, 0, 0)
  const daysAgo = Math.round((midnight(now) - midnight(ms)) / 864e5)   // rounded: a day can have 23 or 25 hours
  const part = options => d.toLocaleDateString('en-GB', options)       // the app speaks English; only the time follows the computer
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`
  const day = ['Today', 'Yesterday'][daysAgo] || `${part({ weekday: 'short' })} ${part({ day: 'numeric', month: 'short' })}${year}`
  return `${day}, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
}

// ---------- doing things ----------
async function act(name, value) {
  text($('problem'), '')
  try { await app.do(name, value); return true } catch (e) { text($('problem'), e.message); return false }
}

async function save(change) {
  state = { ...state, settings: { ...state.settings, ...change } }   // shown at once
  paint()
  if (await act('settings', change)) return true
  render(await app.get())   // not saved: show what is really set
  return false
}

function said(button, words) {
  button.dataset.words ||= button.textContent
  text(button, words)
  setTimeout(() => text(button, button.dataset.words), 2000)
}

const connect = () => { if (!state.drive.connecting) act('connectDrive') }

// ---------- views ----------
function go(next) {
  if (next === view) return
  const first = !view
  view = next
  sharing = stopping = false; mailShown = null   // an email that was typed but not saved is dropped
  for (const main of document.querySelectorAll('.view')) main.hidden = main.id !== view
  for (const slot of $(view).querySelectorAll('[data-slot]')) slot.append($(slot.dataset.slot))
  text($('microphone-label'), view === 'devices' ? 'Say something' : 'Microphone')
  text($('problem'), '')
  if (!state.setupDone) {   // kept on disk: a Mac restarts the app after the screen permission
    if (view === 'set') { delete localStorage.step; act('finishSetup') } else localStorage.step = view
  }
  paint()
  look()
  if (!first) $(view).querySelector('h1').focus()
}

function render(next) {
  const before = state
  state = next
  if (!view) go(state.setupDone ? asked : steps().includes(localStorage.step) ? localStorage.step : 'promise')
  else if (view === 'drive' && !before.drive.connected && state.drive.connected) go('set')
  else paint()
}

function paint() {
  const { settings, drive, permissions, plan } = state

  $('promise-next').disabled = !$('promised').checked
  for (const row of document.querySelectorAll('[data-permission]')) {
    const granted = permissions?.[row.dataset.permission] === 'granted'
    row.querySelector('.st').hidden = !granted
    row.querySelector('.b').hidden = granted
  }
  $('mac-next').disabled = !['microphone', 'camera', 'screen'].every(p => permissions?.[p] === 'granted')

  // aria-disabled while waiting, not disabled: that would throw the keyboard focus away
  $('no-drive').hidden = drive.available
  for (const [button, words] of [[$('connect'), drive.connected ? 'Continue' : 'Sign in with Google'], [$('drive-button'), drive.connected ? 'Change' : 'Sign in']]) {
    button.disabled = !drive.available
    button.setAttribute('aria-disabled', drive.connecting)
    text(button, drive.connecting ? 'Waiting for your browser…' : words)
  }
  text($('drive-who'), !drive.available ? 'Google Drive isn’t set up in this copy yet' : drive.connected ? `${drive.email} · Drive connected` : 'Calls stay on this computer')

  $('later').hidden = plan.kind !== 'own'
  $('headphones').hidden = state.platform !== 'darwin'   // on Windows the recorder takes the speakers' sound out by itself
  $('free').hidden = plan.kind !== 'before'
  $('days').hidden = plan.kind !== 'trial'
  text($('days-text'), `${plan.daysLeft} ${plan.daysLeft === 1 ? 'day' : 'days'} left to try it free`)
  $('yours').hidden = plan.kind !== 'ended' || !state.calls.length
  const now = new Date()
  $('hours').hidden = !plan.hoursUsed || !plan.may
  text($('hours-text'), `I still record every call. Transcripts start again on ${day(new Date(now.getFullYear(), now.getMonth() + 1, 1))}.`)
  const [words, button, does] = planRow(plan)
  text($('plan-text'), words); text($('plan-button'), button)
  $('plan-button').hidden = !button
  $('plan-button').dataset.do = does || ''
  const running = plan.kind === 'paid' ? plan.state : ''
  if (running !== 'active') stopping = false
  $('card-change').hidden = !['active', 'failed'].includes(running)
  $('plan-stop').hidden = running !== 'active'
  $('plan-keep').hidden = running !== 'ending'
  $('plan-two').hidden = stopping || !['active', 'failed', 'ending'].includes(running)
  $('plan-ask').hidden = !stopping
  text($('ask-title'), `Stop on ${day(plan.renews)}?`)
  $('thanks').hidden = !state.thanks
  text($('thanks-text'), `Thank you. You’re on the ${state.thanks} plan.`)
  const free = plan.kind === 'before' ? 'your 7 free days are over' : plan.kind === 'trial' ? `your free days end on ${day(plan.trialEnds)}` : ''
  $('first-pay').hidden = !free
  text($('first-pay'), `You pay when ${free}, not today.`)

  text($('folder-where'), settings.folder || 'Pick one that Dropbox, MEGA, OneDrive or iCloud keeps in sync')
  text($('folder-button'), settings.folder ? 'Change' : 'Choose')
  $('folder-off').hidden = !settings.folder

  document.querySelector(`[name=upload][value=${settings.uploadVideos ? 'videos' : 'sound'}]`).checked = true
  $('videos').checked = settings.uploadVideos
  $('start').checked = settings.startWithComputer
  $('share').checked = sharing || !!settings.shareWith
  $('share-form').hidden = !$('share').checked
  if (mailShown !== settings.shareWith) $('mail').value = mailShown = settings.shareWith   // only when it changed, never over someone's typing
  text($('hotkey'), state.platform === 'darwin' ? '⌘ ⌥ R' : 'Ctrl Alt R')
  text($('version'), `Version ${state.version}`)

  paintCard()
  keyed($('warnings'), state.warnings, 'warning-row', paintWarning)
  keyed($('list'), state.calls, 'call-row', paintCall)
  $('empty').hidden = state.calls.length > 0
  follow()
}

function paintCard() {
  const { recording, pausedUntil, plan } = state, paused = pausedUntil > Date.now(), no = !recording && !plan.may && stopped(plan)
  const [dot, title, about, button, icon] = recording
    ? ['r', recording.app ? `Recording ${recording.app}` : 'Recording', clock(Date.now() - recording.since), 'Stop', 'stop']
    : no ? ['', ...no.slice(0, 3), '']
    : paused ? ['', 'Paused until tomorrow', 'Calls aren’t recorded', 'Resume', '']
    : ['g', 'Waiting for a call', view === 'set' ? 'Zoom, Google Meet, Teams and others' : 'It starts by itself', 'Record now', 'rec']
  $('card-dot').className = `dot ${dot}`
  text($('card-title'), title)
  text($('card-text'), about)
  $('card-button').hidden = view === 'set' && !recording && !paused && !no
  $('card-button').classList.toggle('p', !!no)
  label($('card-button'), button, icon)
}

function label(el, words, icon) {   // an icon (or none) and words, in markup that is already there
  el.querySelector('svg').toggleAttribute('hidden', !icon)
  el.querySelector('use').setAttribute('href', `#i-${icon}`)
  text(el.querySelector('span'), words)
}

/** One element per item, kept by its id, so a row that has the focus stays the same row. */
function keyed(box, items, template, fill) {
  const old = new Map([...box.children].map(el => [el.item.id, el]))
  const rows = items.map(item => {
    const el = old.get(item.id) || $(template).content.firstElementChild.cloneNode(true)
    el.item = item
    fill(el, item)
    return el
  })
  for (const el of old.values()) if (!rows.includes(el)) el.remove()
  rows.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null) })
}

function paintWarning(el, { title, text: words, button }) {
  text(el.querySelector('b'), title)
  text(el.querySelector('small'), words)
  el.querySelector('button').hidden = !button
  text(el.querySelector('button'), button ? button.label : '')
}

function paintCall(el, { title, startedAt, seconds, status, percent, note }) {
  const [words, colour = '', icon = ''] = STATUS[status] || ['']
  const uploading = status === 'uploading' && percent != null
  text(el.querySelector('.tt'), title)
  text(el.querySelector('.when'), when(startedAt) + (seconds && status !== 'recording' ? ` · ${howLong(seconds)}` : ''))
  text(el.querySelector('.note'), note || '')
  el.querySelector('progress').hidden = !uploading
  el.querySelector('progress').value = uploading ? percent : 0
  el.querySelector('.st').className = `st ${colour}`
  label(el.querySelector('.st'), uploading ? `${words} ${Math.round(percent)}%` : words, icon)
}

// ---------- camera and microphone ----------
async function look() {
  if (picking()) devices = await navigator.mediaDevices.enumerateDevices()
  follow()
}

const picking = () => (view === 'devices' || view === 'settings') && !document.hidden

/** 0 a real camera, 1 can't tell, 2 a virtual one. */
const rank = name => VIRTUAL.test(name) ? 2 : USB_IDS.test(name) || (state.platform === 'darwin' && /facetime|built-in/i.test(name)) ? 0 : 1

/** Fills both lists, then points the picture and the bar at what is chosen. Does nothing when nothing changed. */
function follow() {
  if (!devices) return
  const { camera, microphone } = state.settings

  const cameras = [...new Set(devices.filter(d => d.kind === 'videoinput').map(d => d.label))].sort((a, b) => rank(a) - rank(b))
  const chosen = cameras.includes(camera) ? camera : cameras[0] ?? ''
  fill($('camera'), cameras.map(name => [name, shortName(name) || 'Camera']), chosen, 'No camera found')
  film(picking() && cameras.length ? chosen : null)

  const inputs = devices.filter(d => d.kind === 'audioinput')
  const real = inputs.filter(d => d.label && d.deviceId !== 'default' && d.deviceId !== 'communications')
  const usual = inputs.find(d => d.deviceId === 'default') || inputs[0]
  // Chromium calls it "Default - Headset (…)", in the computer's language: the device whose name it ends with is the one
  const usualName = shortName(real.find(d => usual.label.endsWith(d.label))?.label || '')
  const mic = real.find(d => d.label === microphone)
  fill($('microphone'), inputs.length ? [['', 'Computer’s default' + (usualName && ` · ${usualName}`)], ...real.map(d => [d.label, shortName(d.label)])] : [],
    mic ? mic.label : '', 'No microphone found')
  listen(picking() ? mic || usual : null)
}

function fill(select, options, value, none) {
  select.disabled = !options.length
  if (!options.length) options = [['', none]]
  const list = JSON.stringify(options)
  if (select.list !== list) { select.list = list; select.replaceChildren(...options.map(([v, words]) => new Option(words, v))) }
  if (select.value !== value) select.value = value
}

let filmed = null, noPicture = 0, video = null

function picture(live, words = '') {
  $(state.platform === 'darwin' ? 'video' : 'canvas').hidden = $('live').hidden = !live
  text($('no-picture'), words)
}

function film(name) {   // a camera's label, or null to stop
  if (name === filmed) return
  filmed = name
  clearTimeout(noPicture)
  picture(false)
  const failed = () => { if (filmed === name) picture(false, 'No picture from this camera') }
  if (name !== null) noPicture = setTimeout(failed, NO_PICTURE)
  // On Windows the app reads the camera and sends pictures: opening it here would take it away from a call.
  if (state.platform !== 'darwin') return void app.do('preview', name).catch(failed)
  video?.getTracks().forEach(t => t.stop())
  video = null
  if (name === null) return
  const { deviceId } = devices.find(d => d.kind === 'videoinput' && d.label === name)
  navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId } } }).then(stream => {
    if (filmed !== name || video) return stream.getTracks().forEach(t => t.stop())   // too late: another one was picked
    $('video').srcObject = video = stream
    return $('video').play()
  }).catch(failed)
}

$('video').onplaying = () => { clearTimeout(noPicture); picture(true) }

let drawing = false
app.on('picture', async jpeg => {
  if (drawing || filmed === null) return   // still busy with the last one: skip this one
  drawing = true
  const name = filmed
  try {
    const bitmap = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' })), canvas = $('canvas')
    if (filmed === name) {
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) { canvas.width = bitmap.width; canvas.height = bitmap.height }
      canvas.getContext('2d').drawImage(bitmap, 0, 0)
      picture(true)
      clearTimeout(noPicture)
      noPicture = setTimeout(() => { if (filmed === name) picture(false, 'No picture from this camera') }, NO_PICTURE)   // it may be unplugged later
    }
    bitmap.close()
  } catch { /* half a picture: the next one is on its way */ }
  drawing = false
})

let heard = '', stopListening = () => {}

function level(percent) {
  $('level').setAttribute('aria-valuenow', Math.round(percent))
  $('level').firstElementChild.style.width = `${percent}%`
}

async function listen(device) {   // a microphone, or null to stop
  const key = device ? device.deviceId + device.label : ''
  if (key === heard) return
  heard = key
  stopListening()
  stopListening = () => {}   // once: closing a closed AudioContext is an error
  text($('no-sound'), '')
  if (!device) return
  let stream, context, frame, shown = 0, stopped = false
  stopListening = () => {
    stopped = true
    cancelAnimationFrame(frame)
    stream?.getTracks().forEach(t => t.stop())
    context?.close()
    level(0)
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: device.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
  } catch { if (!stopped) text($('no-sound'), 'No sound from this microphone'); return }
  if (stopped) return stream.getTracks().forEach(t => t.stop())   // another one was picked while this one opened
  context = new AudioContext()
  const analyser = context.createAnalyser(), wave = new Float32Array(analyser.fftSize)
  context.createMediaStreamSource(stream).connect(analyser)
  const measure = () => {
    analyser.getFloatTimeDomainData(wave)
    const dB = 10 * Math.log10(wave.reduce((sum, x) => sum + x * x, 0) / wave.length + 1e-12)
    const now = Math.min(100, Math.max(0, (dB - QUIET) / (LOUD - QUIET) * 100))
    shown += (now - shown) * (now > shown ? .4 : .08)   // up fast, down slowly
    level(shown)
    frame = requestAnimationFrame(measure)
  }
  measure()
}

// ---------- events ----------
document.addEventListener('click', e => {
  const { do: what, read } = e.target.closest('[data-do],[data-read]')?.dataset || {}
  if (what) return act(what)
  if (read) return act('readPage', read)
  const to = e.target.closest('[data-go]')?.dataset.go
  if (to) go(to === 'next' || to === 'back' ? steps()[steps().indexOf(view) + (to === 'next' ? 1 : -1)] : to)
})
$('promised').onchange = paint
const ask = open => { stopping = open; paint(); (open ? $('ask-title') : $('plan-stop')).focus() }
/** Stops the plan at the end of the paid days, or takes that back. One click at a time. */
async function stopPlan(button, stop) {
  if (button.getAttribute('aria-disabled') === 'true') return
  button.setAttribute('aria-disabled', true)
  const done = await act('stopPlan', stop)
  button.setAttribute('aria-disabled', false)
  if (!done) return
  render(await app.get())
  $(stop ? 'plan-keep' : 'plan-stop').focus()
}
$('plan-stop').onclick = () => ask(true)
$('ask-keep').onclick = () => ask(false)
$('ask-stop').onclick = () => stopPlan($('ask-stop'), true)
$('plan-keep').onclick = () => stopPlan($('plan-keep'), false)
$('pay').onclick = async () => { if (await act('choosePlan', document.querySelector('[name=plan]:checked').value)) said($('pay'), 'Opening your browser…') }
$('copy').onclick = async () => { if (await act('copy', $('line').textContent)) said($('copy'), 'Copied') }
$('mac').onclick = e => { if (e.target.closest('li .b')) act('permission', e.target.closest('li').dataset.permission) }
$('connect').onclick = () => state.drive.connected ? go('set') : connect()
$('drive-button').onclick = connect
$('folder-button').onclick = () => act('chooseFolder')
$('folder-off').onclick = () => save({ folder: '' })
$('close').onclick = () => act('close')
$('test').onclick = () => { go('calls'); act('testRecording') }   // that is where the test shows up
$('card-button').onclick = () => {
  const { recording, pausedUntil, plan } = state
  if (!recording && !plan.may) { const what = stopped(plan)[3]; return what === 'connectDrive' ? connect() : act(what) }
  // "Record now" turns into "Stop" under the mouse, so a double click, or a call that starts just then, must not stop it
  if (recording) { if (Date.now() - recording.since > 1000) act('stop') } else act(pausedUntil > Date.now() ? 'resume' : 'record')
}
$('warnings').onclick = e => { if (e.target.closest('button')) act(e.target.closest('.wn').item.button.do) }
$('list').onclick = e => { if (e.target.closest('button')) act('openCall', e.target.closest('li').item.id) }

$('camera').onchange = e => save({ camera: e.target.value })
$('microphone').onchange = e => save({ microphone: e.target.value })
$('drive').onchange = e => save({ uploadVideos: e.target.value === 'videos' })
$('videos').onchange = e => save({ uploadVideos: e.target.checked })
$('start').onchange = e => save({ startWithComputer: e.target.checked })
$('share').onchange = e => {
  sharing = e.target.checked
  if (!sharing && state.settings.shareWith) return save({ shareWith: '' })
  paint()
  if (sharing) $('mail').focus()
}
$('share-form').onsubmit = async e => {
  e.preventDefault()
  if (await save({ shareWith: $('mail').value.trim() })) { sharing = false; said($('mail-save'), 'Saved') }
}

navigator.mediaDevices.addEventListener('devicechange', look)
document.addEventListener('visibilitychange', () => {
  if (!state) return
  if (document.hidden && view === 'set') go('calls')   // setup is over: the window opens on the calls from now on
  else { paint(); look() }
})
addEventListener('pagehide', () => { if (state) { film(null); listen(null) } })
setInterval(() => { if (state && !document.hidden) paintCard() }, 250)   // the running time

app.on('show', to => { asked = to; if (state?.setupDone) go(to) })
app.on('state', render)
app.get().then(first => { if (!state) render(first) })
