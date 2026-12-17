// The small REC pill that stays on screen while recording.
const $ = id => document.getElementById(id)
const CAMERA = { on: '', waiting: 'camera off', none: 'no camera' }
let recording = null

function clock(ms) {   // the same as in app.js
  const s = Math.max(0, Math.floor(ms / 1000)), two = n => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

function paint() {
  $('pill').hidden = !recording
  if (!recording) return
  const time = clock(Date.now() - recording.since), camera = CAMERA[recording.camera]
  if ($('time').textContent !== time) $('time').textContent = time
  if ($('camera').textContent !== camera) $('camera').textContent = camera
}

const render = state => { recording = state.recording; paint() }
$('more').onclick = () => app.do('pillMenu')
app.on('state', render)
app.get().then(render)
setInterval(paint, 250)
