// The recorder page: four streams, each into its own file, a piece every second (a crash loses seconds, not the call).
//   screen  the screen the call is on       others  the computer's sound (on a call: everyone else)
//   camera  the camera on its own           mic     left: the microphone, unprocessed. right: the same without what the
//                                                   speakers played, for calls without headphones. finish.js picks one
// Both videos also carry one shared sound track, left = mic, right = others. It is what lines the files up afterwards:
// a recorder's start event comes up to 1.2 s late for video (measured 2026-12-16), so the clock can't.
// One stream failing never stops the others: its error is written down instead.
const VIDEO_TYPES = ['video/x-matroska;codecs=avc1', 'video/webm;codecs=h264', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8']
const AUDIO_TYPE = 'audio/webm;codecs=opus'
const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
const BITS = { screen: 3_000_000, camera: 6_000_000, audio: 192_000 }
const VIDEO = VIDEO_TYPES.find(t => MediaRecorder.isTypeSupported(t))
const media = navigator.mediaDevices

let recorders = {}, queues = {}, info = { streams: {} }, sound = null

function record(name, stream, mimeType, bits) {
  const ext = mimeType.includes('matroska') ? 'mkv' : 'webm'
  const s = info.streams[name] = { file: `${name}.${ext}`, mime: mimeType, bytes: 0, settings: (stream.getVideoTracks()[0] || stream.getTracks()[0]).getSettings() }
  const r = recorders[name] = new MediaRecorder(stream, { mimeType, ...bits })
  queues[name] = Promise.resolve()
  r.onstart = () => { s.startedAt = Date.now(); window.rec.info(info) }    // on the disk at once: a crash must not lose it
  r.onerror = e => { s.error = String(e.error || e) }
  r.ondataavailable = e => {
    if (!e.data.size) return
    s.bytes += e.data.size
    // One after another, so two pieces can never swap places on their way to the file.
    queues[name] = queues[name].then(async () => window.rec.chunk(name, ext, await e.data.arrayBuffer()))
  }
  r.start(1000)
}

/** The shared sound track, and the microphone's own way out. Both exist at once and are silent until sound arrives. */
function sharedSound() {
  const ctx = new AudioContext({ sampleRate: 48000 })
  const merge = ctx.createChannelMerger(2), out = ctx.createMediaStreamDestination()
  merge.connect(out)
  // Silence, always plugged in. A mixer with no source gives nothing at all, not even silence, and the videos wait for its
  // sound: with no microphone and no speakers they stayed empty (a clean Windows machine, 2026-12-16).
  const silence = new ConstantSourceNode(ctx, { offset: 0 })
  silence.connect(merge, 0, 0)
  silence.start()
  return {
    ctx, track: out.stream.getAudioTracks()[0],
    /** Sends a stream into the shared track. Returns its source, and the same in mono. */
    add(stream, channel) {
      const source = ctx.createMediaStreamSource(stream)
      const mono = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit' })
      source.connect(mono).connect(merge, 0, channel)
      return { source, mono }
    },
  }
}

// ---------- microphone ----------
async function findMicrophone(label) {
  const found = label && (await media.enumerateDevices()).find(d => d.kind === 'audioinput' && d.label === label)
  return media.getUserMedia({ audio: { ...RAW, ...(found && { deviceId: { exact: found.deviceId } }) } })
}
/**
 * The same microphone once more, without anything the computer plays. Measured on this laptop's own speakers, 2026-12-17:
 * 40 of the other person's 40 words were in the plain track, none in this one, and the coach's own words stayed.
 * Not on a Mac yet: there it may go through Apple's voice processing, which can turn the call itself down. Try it on a real one first.
 */
async function withoutSpeakers(deviceId) {
  if (navigator.platform.startsWith('Mac')) return null
  return media.getUserMedia({ audio: { ...RAW, echoCancellation: { exact: 'all' }, deviceId: { exact: deviceId } } }).catch(e => { info.cleaning = String(e); return null })
}
/** Goes through the sound context, so that a headset dying mid-call can be followed by the next microphone in one file. */
async function microphone(label) {
  const mine = sound, way = mine.ctx.createMediaStreamDestination(), pair = mine.ctx.createChannelMerger(2)
  pair.connect(way)
  const silence = new ConstantSourceNode(mine.ctx, { offset: 0 })     // as in sharedSound(): never a mixer with no source
  silence.connect(pair, 0, 0)
  silence.start()
  const plug = async wanted => {
    const stream = await findMicrophone(wanted), track = stream.getAudioTracks()[0]
    const clean = await withoutSpeakers(track.getSettings().deviceId)
    const { source, mono } = mine.add(stream, 0)
    mono.connect(pair, 0, 0)
    const second = clean && mine.ctx.createMediaStreamSource(clean)
    if (second) second.connect(new GainNode(mine.ctx, { channelCount: 1, channelCountMode: 'explicit' })).connect(pair, 0, 1)
    else mono.connect(pair, 0, 1)
    info.cleaning ||= clean ? 'on' : 'off'
    mine.mic = new MediaStream([track, ...(clean?.getTracks() || [])])
    track.onended = async () => {
      source.disconnect(); mono.disconnect(); second?.disconnect()
      clean?.getTracks().forEach(t => t.stop())
      ;(info.micChanges ||= []).push(Date.now())
      for (let i = 0; i < 30 && sound === mine; i++) {       // the next one may take a moment to appear
        try { return await plug('') } catch { await new Promise(r => setTimeout(r, 2000)) }
      }
    }
  }
  await plug(label)
  record('mic', way.stream, AUDIO_TYPE, { audioBitsPerSecond: 256_000 })     // two voices' worth
}

// ---------- camera ----------
let shown = null   // { canvas, pen, writer, size }
let busy = false
/** One picture of the camera. The first one starts the recording and sets its size. */
async function show(picture) {
  const width = picture.displayWidth ?? picture.width, height = picture.displayHeight ?? picture.height
  if (!shown) {
    const track = new MediaStreamTrackGenerator({ kind: 'video' })
    // A call app may change the camera's size mid-call; the file can't. So: one size, at least 720 high, and a picture
    // of another shape is fitted inside it with black bars, never stretched.
    const k = Math.max(1, 720 / height)
    const canvas = new OffscreenCanvas(Math.round(width * k / 2) * 2, Math.round(height * k / 2) * 2)
    shown = { canvas, pen: canvas.getContext('2d'), writer: track.writable.getWriter() }
    record('camera', new MediaStream([track, sound.track]), VIDEO, { videoBitsPerSecond: BITS.camera, audioBitsPerSecond: BITS.audio })
  }
  const { canvas, pen } = shown, s = info.streams.camera, size = `${width}x${height}`
  if (size !== shown.size) {
    shown.size = size
    ;(s.sizes ||= []).push({ size, at: Date.now() })
    pen.fillRect(0, 0, canvas.width, canvas.height)
  }
  const fit = Math.min(canvas.width / width, canvas.height / height), w = width * fit, h = height * fit
  pen.drawImage(picture, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h)
  await shown.writer.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000 }))
  s.pictures = (s.pictures || 0) + 1
}
async function take(picture) {
  if (busy || !sound) return picture.close()     // behind, or over: skip this one, never queue up
  busy = true
  try { await show(picture) } catch (e) { info.pictureError = String(e) } finally { busy = false; picture.close() }
}
// Windows: the pictures come from win/cam-share.cs, because opening the camera here would take it from the call app.
window.rec.onPicture(async jpeg => { if (!busy && sound) take(await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }))) })
// Mac: any number of apps can have the camera, so it is simply opened.
let eye = null
async function film(label) {
  const found = (await media.enumerateDevices()).find(d => d.kind === 'videoinput' && d.label === label)
  const stream = await media.getUserMedia({ video: { ...(found && { deviceId: { exact: found.deviceId } }), width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } })
  eye = stream.getVideoTracks()[0]
  const reader = new MediaStreamTrackProcessor({ track: eye }).readable.getReader()
  ;(async () => { for (let r; !(r = await reader.read()).done;) take(r.value) })()
}
function unfilm() { eye?.stop(); eye = null }

// ---------- start and stop ----------
async function start({ microphone: micLabel = '' } = {}) {
  recorders = {}; queues = {}; shown = null
  info = { requestedAt: Date.now(), streams: {} }
  sound = sharedSound()
  const jobs = {
    screen: async () => {
      const video = { frameRate: { ideal: 30 } }
      // Screen and sound are asked for together, so a computer without speakers refuses both. Then: the screen alone.
      const display = await media.getDisplayMedia({ video, audio: RAW }).catch(e => {
        info.streams.others = { error: `${e.name}: ${e.message}` }
        return media.getDisplayMedia({ video })
      })
      if (display.getAudioTracks().length) {
        const others = new MediaStream(display.getAudioTracks())
        sound.add(others, 1)
        record('others', others, AUDIO_TYPE, { audioBitsPerSecond: BITS.audio })
      } else info.streams.others ||= { error: 'the screen came with no sound track' }
      record('screen', new MediaStream([...display.getVideoTracks(), sound.track]), VIDEO, { videoBitsPerSecond: BITS.screen, audioBitsPerSecond: BITS.audio })
    },
    mic: () => microphone(micLabel),
  }
  await Promise.all(Object.entries(jobs).map(([name, job]) => job().catch(e => {
    info.streams[name] = { ...info.streams[name], error: `${e.name}: ${e.message}` }
  })))
  return Object.fromEntries(Object.entries(info.streams).map(([name, s]) => [name, s.error || 'ok']))
}

async function stop() {
  unfilm()
  await Promise.all(Object.values(recorders).map(r => new Promise(done => {
    if (r.state === 'inactive') return done()
    r.onstop = done
    r.stop()
  })))
  await Promise.all(Object.values(queues))
  const { ctx, mic } = sound
  sound = null                     // first, so the microphone ending below isn't taken for a headset that died
  mic?.getTracks().forEach(t => t.stop())
  for (const r of Object.values(recorders)) r.stream.getTracks().forEach(t => t.stop())
  await ctx.close()
  return info
}

// ---------- what is plugged in ----------
async function devices() {
  const all = await media.enumerateDevices(), of = kind => all.filter(d => d.kind === kind && d.label).map(d => d.label)
  window.rec.devices({ cameras: of('videoinput'), microphones: of('audioinput') })
}
media.ondevicechange = devices
devices()
