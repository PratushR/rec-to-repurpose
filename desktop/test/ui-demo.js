// Look at the app's screens in a plain browser: node desktop/test/ui-demo.js, then open an address it prints.
// window.app, the cameras and the microphones are made up here. No real device is opened.
// More: &step=devices (first run: promise, devices, drive, set), &camera=waiting or none (pill, recording), &fail (every action is refused), &nodrive, &nopicture, &nodevices
// The checks at the end of fake() run on every page: "checks passed" in the console, or what failed.
const http = require('http'), fs = require('fs'), path = require('path')
const UI = path.join(__dirname, '..', 'ui')
const DEMOS = ['firstrun', 'calls', 'empty', 'recording', 'waiting', 'warnings', 'paused', 'settings', 'mac', 'pill', 'before', 'trial', 'lastday', 'ended', 'planended', 'signedout', 'unchecked', 'hours', 'paid', 'ending', 'cancelled', 'failedcard', 'thanks']   // from "before" on: &view=settings shows the plan there
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' }

function fake() {   // runs in the page, before the page's own script
  const q = new URLSearchParams(location.search), which = q.get('demo') || 'calls', mac = which === 'mac'
  const at = (daysAgo, h, m) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); return d.setHours(h, m, 0, 0) }
  const call = (id, title, startedAt, min, status, percent = null, note = '') => ({ id, title, startedAt, seconds: min * 60, status, percent, note })
  const meet = call('b', 'Google Meet', at(1, 18, 0), 48, 'inDrive'), old = call('c', 'Zoom', at(2, 15, 30), 62, 'inDrive')
  const recording = { app: 'Zoom', since: Date.now() - 252_000, camera: q.get('camera') || 'on', manual: false }
  const firstRun = which === 'firstrun' || mac
  const state = {
    platform: mac ? 'darwin' : 'win32', version: '0.1.0', setupDone: !firstRun,
    settings: { camera: '', microphone: '', uploadVideos: true, shareWith: '', folder: '', startWithComputer: true },
    permissions: mac ? { microphone: 'granted', camera: 'granted', screen: 'denied' } : null,
    drive: { available: !q.has('nodrive'), connected: !firstRun && which !== 'signedout' && !q.has('nodrive'), connecting: false, email: firstRun ? '' : 'coach@example.com' },
    plan: {
      firstrun: { kind: 'signedOut', may: false }, mac: { kind: 'signedOut', may: false }, signedout: { kind: 'signedOut', may: false }, before: { kind: 'before', may: true },
      trial: { kind: 'trial', may: true, daysLeft: 5, trialEnds: at(-5, 12, 0) }, lastday: { kind: 'trial', may: true, daysLeft: 1, trialEnds: at(-1, 12, 0) },
      ended: { kind: 'ended', may: false, trialEnds: at(1, 12, 0) }, planended: { kind: 'ended', may: false, paidUntil: at(1, 12, 0) }, unchecked: { kind: 'unchecked', may: false },
      hours: { kind: 'paid', may: true, plan: 'monthly', paidUntil: at(-20, 12, 0), hoursUsed: true },
      ending: { kind: 'paid', may: true, plan: 'monthly', state: 'ending', paidUntil: at(-20, 12, 0) }, cancelled: { kind: 'paid', may: true, plan: 'monthly', state: 'cancelled', paidUntil: at(-20, 12, 0) },
      failedcard: { kind: 'paid', may: true, plan: 'monthly', state: 'failed', paidUntil: at(-6, 12, 0), renews: at(1, 12, 0) },
    }[which] || { kind: 'paid', may: true, plan: 'yearly', state: 'active', paidUntil: at(-303, 12, 0), renews: at(-300, 12, 0) },
    thanks: which === 'thanks' ? 'yearly' : '',
    recording: ['recording', 'pill'].includes(which) ? recording : null,
    pausedUntil: which === 'paused' ? at(-1, 0, 0) : 0,
    calls: {
      firstrun: [], mac: [], empty: [],
      recording: [call('a', 'Zoom', recording.since, 0, 'recording'), meet, old],
      waiting: [call('a', 'Zoom', at(0, 15, 30), 52, 'waiting'), call('d', 'Google Meet', at(0, 11, 0), 35, 'waiting'), old],
      warnings: [call('a', 'Zoom', at(0, 15, 30), 52, 'failed', null, 'The disk was full'), call('d', 'Call', at(0, 11, 0), 1 / 6, 'onComputer'), call('e', '<b>Teams</b>', at(1, 9, 5), 61, 'inDrive', null, 'No transcript'), call('f', 'Zoom', at(400, 9, 5), 60, 'transcribing'), meet, old],
    }[which] || [call('a', 'Zoom', at(0, 15, 30), 52, 'uploading', 62), meet, old],
    warnings: {
      waiting: [{ id: 'full', title: 'Your Google Drive is full', text: '2 calls are safe on this computer. They upload when there’s room.', button: null }],
      failedcard: [{ id: 'payment', title: 'Your payment didn’t go through', text: 'I keep recording until 31 Dec. Change your card so nothing is missed.', button: { label: 'Change card', do: 'changeCard' } }],
      warnings: [{ id: 'cam', title: 'Your webcam isn’t plugged in', text: 'I’ll use the built-in one until it’s back.', button: null },
        { id: 'disk', title: 'About 1 hour of recording left', text: 'This computer has 2 GB free.', button: { label: 'Delete calls already in Drive', do: 'deleteUploaded' } }],
    }[which] || [],
  }
  if (!q.has('keep')) localStorage.clear()
  if (firstRun && q.get('step') || mac) localStorage.step = q.get('step') || 'mac'

  const heard = { state: [], picture: [], show: [] }, tell = (name, value) => heard[name].forEach(fn => fn(value))
  const push = change => { Object.assign(state, change); tell('state', structuredClone(state)) }
  const later = ms => new Promise(done => setTimeout(done, ms))

  // A drawn person, as the camera
  const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), c = canvas.getContext('2d')
  const draw = () => {
    const x = 320 + Math.sin(Date.now() / 600) * 12
    c.fillStyle = '#73909c'; c.fillRect(0, 0, 640, 360); c.fillStyle = '#9db2ba'; c.fillRect(70, 44, 124, 156)
    c.fillStyle = '#2d4654'; c.beginPath(); c.ellipse(x, 380, 165, 125, 0, 0, 7); c.fill()
    c.fillStyle = '#c99674'; c.fillRect(x - 30, 200, 60, 75); c.beginPath(); c.ellipse(x, 160, 62, 76, 0, 0, 7); c.fill()
    c.fillStyle = '#35261f'; c.beginPath(); c.ellipse(x, 112, 66, 48, 0, Math.PI, 2 * Math.PI); c.fill()
  }
  let filming = 0
  const actions = {
    settings: change => push({ settings: { ...state.settings, ...change } }),
    finishSetup: () => push({ setupDone: true }),
    connectDrive: async () => { push({ drive: { ...state.drive, connecting: true } }); await later(2500); push({ drive: { ...state.drive, connecting: false, connected: true, email: 'coach@example.com' }, plan: { kind: 'before', may: true } }) },
    preview: name => {
      clearInterval(filming)
      if (name === null || q.has('nopicture')) return
      filming = setInterval(() => { draw(); canvas.toBlob(async b => tell('picture', new Uint8Array(await b.arrayBuffer())), 'image/jpeg', .8) }, 66)
    },
    record: () => push({ recording: { app: null, since: Date.now(), camera: 'on', manual: true } }),
    testRecording: async () => { actions.record(); await later(10_000); actions.stop() },
    stop: () => push({ recording: null, calls: [call(String(Date.now()), 'Call', state.recording.since, (Date.now() - state.recording.since) / 60_000, 'finishing'), ...state.calls.filter(x => x.status !== 'recording')] }),
    resume: () => push({ pausedUntil: 0 }),
    stopPlan: async stop => { await later(700); push({ plan: { ...state.plan, state: stop ? 'ending' : 'active', renews: at(-300, 12, 0), paidUntil: at(-300, 12, 0) } }) },
    permission: name => push({ permissions: { ...state.permissions, [name]: 'granted' } }),
  }
  const done = []
  // Read-only and fixed, as Electron's contextBridge makes it: a "const app" in the page's script must fail here too
  Object.defineProperty(window, 'app', { value: Object.freeze({
    get: async () => structuredClone(state),
    on: (name, fn) => { heard[name].push(fn) },
    do: async (name, value) => {
      done.push([name, value]); console.log('do', name, JSON.stringify(value))
      if (q.has('fail')) throw new Error('That didn’t work. Try again in a minute.')
      return actions[name]?.(value)
    },
  }) })
  const demo = window.demo = { state, push, tell, done, streams: [] }   // for poking at it from the console

  const device = (kind, deviceId, label) => ({ kind, deviceId, label, groupId: '' })
  demo.devices = q.has('nodevices') ? [] : [
    device('audioinput', 'default', 'Default - Headset (Jabra Evolve2) (0b0e:24c7)'), device('audioinput', 'communications', 'Communications - Headset (Jabra Evolve2) (0b0e:24c7)'),
    device('audioinput', 'm1', 'Microphone Array (Realtek(R) Audio)'), device('audioinput', 'm2', 'Headset (Jabra Evolve2) (0b0e:24c7)'),
    device('videoinput', 'c1', 'OBS Virtual Camera'), device('videoinput', 'c2', mac ? 'FaceTime HD Camera' : '720p HD Camera (2b7e:b563)'), device('audiooutput', 'default', 'Default - Headset'),
  ]
  navigator.mediaDevices.enumerateDevices = async () => demo.devices
  navigator.mediaDevices.getUserMedia = async ({ audio, video }) => {
    let stream
    if (video) {
      if (!mac) throw new Error('never open a camera from the page on Windows')
      setInterval(draw, 66); stream = canvas.captureStream(15)
    } else {   // speech at normal distance: about -35 dB, coming and going
      const context = new AudioContext(), tone = context.createOscillator(), volume = context.createGain(), out = context.createMediaStreamDestination()
      tone.connect(volume).connect(out); tone.start()
      setInterval(() => { volume.gain.value = .025 * (1 + Math.sin(Date.now() / 250)) }, 50)
      stream = out.stream
    }
    demo.streams.push({ kind: video ? 'video' : 'audio', id: (audio || video).deviceId.exact, live: () => stream.getTracks().some(t => t.readyState === 'live') })
    return stream
  }

  addEventListener('load', () => {
    if (which === 'settings' || q.get('view')) tell('show', q.get('view') || 'settings')
    const wrong = [], is = (got, want) => { if (got !== want) wrong.push(`${got} should be ${want}`) }
    is(clock(4_900), '0:04'); is(clock(760_000), '12:40'); is(clock(3_600_000), '1:00:00'); is(clock(-5), '0:00')
    if (which !== 'pill') {
      const now = new Date(2026, 11, 16, 20, 0).getTime(), day = (...t) => when(new Date(...t).getTime(), now).split(',')[0]
      is(day(2026, 11, 16, 0, 0), 'Today'); is(day(2026, 11, 15, 23, 59), 'Yesterday'); is(day(2026, 11, 14, 15, 30), 'Mon 14 Dec'); is(day(2025, 11, 31), 'Wed 31 Dec 2025')
      is(howLong(10), '10 sec'); is(howLong(3120), '52 min'); is(howLong(3599), '1 h'); is(howLong(3720), '1 h 2 min')
      is(shortName('720p HD Camera (2b7e:b563)'), '720p HD Camera'); is(shortName('Microphone (Realtek(R) Audio)'), 'Microphone (Realtek(R) Audio)')
    }
    wrong.length ? console.error('checks failed: ' + wrong.join('; ')) : console.log('checks passed')
  })

}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  let name = path.basename(url.pathname) || (url.searchParams.get('demo') === 'pill' ? 'pill.html' : 'app.html')
  if (name === 'demo.js') return res.writeHead(200, { 'content-type': TYPES['.js'] }).end(`(${fake})()`)
  fs.readFile(path.join(UI, name), 'utf8', (err, body) => {
    if (err) return res.writeHead(404).end()
    if (name.endsWith('.html')) body = body.replace('<script', '<script src="demo.js"></script>\n<script')
    res.writeHead(200, { 'content-type': TYPES[path.extname(name)] || 'text/plain' }).end(body)
  })
}).listen(Number(process.env.PORT) || 4175, '127.0.0.1', function () {
  for (const d of DEMOS) console.log(`http://127.0.0.1:${this.address().port}/?demo=${d}`)
})
