// When to record, and when to film. No clock, no files and no windows in here, so every rule can be tested in a blink.
// The app calls tick() about once a second and does what comes back, in order:
//   { do: 'start', app }          start recording
//   { do: 'stop', until }         the call is over, keep it. until = when it really ended; what came after is the coach's
//                                 own screen while we waited for a rejoin, and must not stay in the files
//   { do: 'discard' }             not a call after all, or the coach said no: delete it
//   { do: 'film' }                start reading the camera
//   { do: 'unfilm' }              stop reading the camera
//   { do: 'cut', from, to }       remove this stretch from the camera file: the coach believed they were off camera
const MIN_CALL = 30_000     // the microphone was held for less than this: a voice message or a test, not a call
const BLINK = 5_000         // in those first seconds, a release this short is the app switching microphones
const CALL_OVER = 60_000    // the microphone is free this long: the call is over. A rejoin sooner stays one recording
const CAMERA_WAIT = 120_000 // the camera is off this long: it was meant (Pratush, 2026-12-16)

function createRules() {
  let call = null      // { app, manual, start, freeSince, camera: 'on' | 'off', cameraOffSince }
  let ignore = false   // "Don't record this one": leave it alone until the microphone is free
  let pausedUntil = 0

  function end(now, what, until) {
    const actions = []
    if (call.camera === 'on') {
      if (call.cameraOffSince && what === 'stop') actions.push({ do: 'cut', from: call.cameraOffSince, to: now })
      actions.push({ do: 'unfilm' })
    }
    call = null
    return [...actions, { do: what, ...(until && { until }) }]
  }

  function begin(now, app, manual) {
    call = { app, manual, start: now, freeSince: 0, camera: 'off', cameraOffSince: 0 }
    return [{ do: 'start', app }]
  }

  /** camera: is a call app using the camera? true, false, or null when it can't be known (then we film). */
  function film(now, camera) {
    const on = camera !== false
    if (call.camera === 'off') {
      if (!on) return []
      call.camera = 'on'; call.cameraOffSince = 0
      return [{ do: 'film' }]
    }
    if (on) { call.cameraOffSince = 0; return [] }
    call.cameraOffSince ||= now
    if (now - call.cameraOffSince < CAMERA_WAIT) return []
    const cut = { do: 'cut', from: call.cameraOffSince, to: now }
    call.camera = 'off'; call.cameraOffSince = 0
    return [{ do: 'unfilm' }, cut]
  }

  return {
    /** apps: the call apps holding a microphone right now, as their program names. */
    tick(now, apps, camera = null) {
      if (!apps.length) ignore = false
      if (!call) {
        if (!apps.length || ignore || now < pausedUntil) return []
        return [...begin(now, apps[0], false), ...film(now, camera)]
      }
      if (call.manual) return film(now, null)          // no call app to follow: only the coach ends this one
      if (apps.length) { call.freeSince = 0; return film(now, camera) }
      call.freeSince ||= now
      const short = call.freeSince - call.start < MIN_CALL
      if (now - call.freeSince >= (short ? BLINK : CALL_OVER)) return end(now, short ? 'discard' : 'stop', short ? 0 : call.freeSince)
      return film(now, camera)
    },
    /** The Record button and the hotkey. */
    record(now) { return call ? [] : [...begin(now, null, true), ...film(now, null)] },
    /** "Stop and keep". The call may still be running, so it must not start again by itself. */
    stop(now) { if (!call) return []; ignore = !call.manual; return end(now, 'stop') },
    /** "Don't record this one". */
    skip(now) { if (!call) return []; ignore = !call.manual; return end(now, 'discard') },
    pause(until) { pausedUntil = until },
    /** What the pill and the tray show. */
    get state() {
      return call ? { recording: true, app: call.app, since: call.start, camera: call.camera === 'off' ? 'none' : call.cameraOffSince ? 'waiting' : 'on' }
        : { recording: false, pausedUntil }
    },
  }
}

module.exports = { createRules, MIN_CALL, BLINK, CALL_OVER, CAMERA_WAIT }
