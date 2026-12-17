// Turns one call folder's raw recordings into the files a coach gets:
//   screen.mp4  the screen, with three sound tracks: both voices, the coach, the others
//   camera.mp4  the camera, with the coach's voice        mic.m4a  the coach        others.m4a  everyone else
// mic.webm holds the coach twice: left as the microphone heard it, right without what the speakers played. Without
// headphones the others are in the left one too; then the right one is used, in all the files.
// Time 0 is the same moment in all four. It is where the earliest raw file begins, so files are only ever moved later
// and nothing is cut off. The gap that leaves at the start is silence, or the first picture standing still. It is not an
// "edit list" (the MP4 way to say "this track starts later"), because video editors don't all respect those.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

// How late the screen file's sound is against its picture, in seconds. The sync test said about 0.1, but part of that is
// the test's own delay (its beep goes through the sound card first) and nobody has measured how much. So: no correction.
const SCREEN_SOUND_LATE = 0
const CUT_MARGIN = 1.5   // seconds: the wall clock is good to about 1 s, so a cut takes this much more on both sides
const END_MARGIN = 2     // seconds kept after the end, for the last word
const LATE_CAMERA = 3    // seconds: a camera that came on later than this gets black until then, not a frozen face

const STEP = 0.01        // sound is matched in steps of 10 ms, a third of a video frame
const SPAN = 20          // seconds of sound in one comparison
const REACH = 4          // seconds searched on both sides of the clock's guess, which is up to 1.5 s off
const SURE = 0.5         // how alike two sounds must be (0-1) to be believed

// Fills holes with silence and follows the file's own clock by at most 1 ms a second, too little to hear.
const STEADY = 'aresample=48000:async=48:first_pts=0'
// On a real call the fast coder was nearest to the raw sound at this bitrate, and five times quicker than the usual one.
const AAC = ['-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '192k']

function run(ffmpeg, args, onStdout) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    p.stdout.on('data', onStdout)
    p.stderr.on('data', d => { said = (said + d).slice(-20_000) })
    p.on('error', reject)
    p.on('close', code => code ? reject(new Error(`ffmpeg ended with ${code}: ${said.slice(-1500)}`)) : resolve(said))
  })
}

/** Reads a raw file once: its video format, and how loud its left, right and both sides are every 10 ms. */
async function listen(ffmpeg, file) {
  const hop = 8000 * STEP, loud = { left: [], right: [], both: [] }
  let l = 0, r = 0, n = 0, rest = Buffer.alloc(0)
  const said = await run(ffmpeg, ['-i', file, '-map', '0:a:0', '-af', 'aresample=8000:async=48:first_pts=0', '-ac', '2', '-f', 's16le', '-'], d => {
    const b = rest.length ? Buffer.concat([rest, d]) : d, end = b.length - b.length % 4
    for (let i = 0; i < end; i += 4) {
      l += Math.abs(b.readInt16LE(i)); r += Math.abs(b.readInt16LE(i + 2))
      if (++n < hop) continue
      loud.left.push(Math.log10(1 + l / hop)); loud.right.push(Math.log10(1 + r / hop)); loud.both.push(Math.log10(1 + (l + r) / hop))
      l = r = n = 0
    }
    rest = b.subarray(end)
  })
  return { ...loud, codec: /Stream #0.*Video: (\w+)/.exec(said)?.[1] }
}

/** How alike n steps of a from i and of b from j are: 1 = the same sound, 0 = nothing in common (or silence). */
function alike(a, i, b, j, n) {
  let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0
  for (let k = 0; k < n; k++) {
    const x = a[i + k], y = b[j + k]
    sa += x; sb += y; aa += x * x; bb += y * y; ab += x * y
  }
  const va = aa - sa * sa / n, vb = bb - sb * sb / n
  return va > 1e-6 * n && vb > 1e-6 * n ? (ab - sa * sb / n) / Math.sqrt(va * vb) : 0
}

/** Where x's time 0 sits in ref, in seconds, or null when there is too little sound to tell. */
function match(x, ref, guess) {
  const n = Math.min(SPAN / STEP, Math.floor(x.length / 2)), reach = REACH / STEP, g = Math.round(guess / STEP)
  if (n < 1 / STEP) return null
  let at = null, best = SURE
  // ponytail: 30 places spread over the call (all of it up to 10 minutes). Look at more if a quiet hour ever fails to match.
  for (let i = 0; i + n <= x.length; i += Math.max(n, Math.floor(x.length / 30))) {
    for (let s = g - reach; s <= g + reach; s++) {
      if (i + s < 0 || i + s + n > ref.length) continue
      const c = alike(x, i, ref, i + s, n)
      if (c > best) { best = c; at = s * STEP }
    }
  }
  return at
}

/**
 * Were the others coming out of the speakers into the microphone? Looks at the moments when they talk and the microphone
 * hears more than the room: with speakers the cleaned side is much quieter then, with headphones both sides are the same.
 */
function leaked(mic, others) {
  const room = [...mic.left].sort((a, b) => a - b)[Math.floor(mic.left.length / 10)], shift = Math.round((mic.at - others.at) / STEP)
  let heard = 0, gone = 0
  for (let i = 0; i < mic.left.length; i++) {
    if (!(others.both[i + shift] > 2.2) || mic.left[i] < room + 0.3) continue        // about -46 dB · 6 dB above the room
    heard++
    if (mic.left[i] - mic.right[i] > 0.4) gone++                                     // 8 dB
  }
  return heard * STEP >= 3 && gone / heard > 0.25
}

/** until: wall-clock ms when the call ended. Nothing after it stays, give or take END_MARGIN. */
async function finishCall(dir, { ffmpeg = 'ffmpeg', onProgress = () => {}, cuts = {}, until = 0 } = {}) {
  const cameraCuts = cuts.camera || []
  for (const c of cameraCuts) if (!(c.from < c.to)) throw new Error(`not a stretch of time: ${JSON.stringify(c)}`)

  // A crash can leave no session.json, or half of one. Then the files are found by their names.
  let streams = {}
  try { streams = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).streams || {} } catch {}
  const raw = {}
  for (const name of ['screen', 'camera', 'mic', 'others']) {
    const file = [streams[name]?.file, `${name}.mkv`, `${name}.webm`].filter(Boolean).map(f => path.join(dir, f)).find(f => fs.existsSync(f))
    if (!file || !fs.statSync(file).size) continue
    // A file cut off in its first second has no sound to read: carry on without it.
    const heard = await listen(ffmpeg, file).catch(e => { if (e.code) throw e; return null })
    if (heard?.both.length) raw[name] = { file, clock: streams[name]?.startedAt, ...heard }
  }

  // The clock is wrong for the videos, so the files are lined up by the sound they share with the screen file.
  const ref = raw.screen || raw.camera || raw.mic || raw.others
  if (!ref) throw new Error(`nothing to finish in ${dir}`)
  for (const [name, f] of Object.entries(raw)) {
    const guess = (f.clock - ref.clock) / 1000 || 0
    if (f === ref) f.at = 0
    else if (ref === raw.mic) f.at = guess                      // no video, so no shared sound. Between two voice files the clock is good.
    else if (name === 'camera') {
      f.at = match(f.both, ref.both, guess)
      f.guessed = f.at === null                             // not one sound in the whole call: the clock is all there is
      f.at ??= guess
    }
    else {
      // mic.webm and others.webm are the better source for the voice files: each has the whole bitrate to itself, others
      // is still in stereo, and they go on if the screen recorder dies. But with too little sound to line one up, its half
      // of the shared track is used: that one can't be out of step.
      const side = name === 'mic' ? 'left' : 'right'
      f.at = match(name === 'mic' ? f.left : f.both, ref[side], guess)
      if (f.at === null) Object.assign(f, { file: ref.file, at: 0, clock: ref.clock, both: ref.both, side: name === 'mic' ? 'c0' : 'c1' })
    }
  }
  const first = Math.min(...Object.values(raw).map(f => f.at))
  for (const f of Object.values(raw)) f.at -= first

  // Black stretches of camera.mp4, in its own seconds. A recorder's clock is only ever late, so the earliest is the true one.
  const zero = Math.min(...Object.values(raw).filter(f => f.clock).map(f => f.clock - f.at * 1000))
  const length = Math.max(...Object.values(raw).map(f => f.at + f.both.length * STEP))
  const end = until && Number.isFinite(zero) ? (until - zero) / 1000 + END_MARGIN : Infinity
  const durationSeconds = end > 1 ? Math.min(length, end) : length
  if (cameraCuts.length && raw.camera && !Number.isFinite(zero)) throw new Error('the camera must be cut, but no start time was saved to find the place')
  const margin = raw.camera?.guessed ? 2 * CUT_MARGIN : CUT_MARGIN
  const black = cameraCuts.map(c => [(c.from - zero) / 1000 - margin, (c.to - zero) / 1000 + margin])
  if (raw.camera?.at > LATE_CAMERA) black.push([0, raw.camera.at])

  // The coach's voice: where it comes from in each file. `clean` = the side of mic.webm without the speakers.
  const clean = !!raw.mic && !raw.mic.side && !!raw.others && leaked(raw.mic, raw.others)
  const input = f => ['-itsoffset', f.at.toFixed(3), '-i', f.file]
  // Copied as it is. Only times change: the first picture stands from 0 on (see the top).
  const copy = late => ['-c:v', 'copy', '-bsf:v', `setts=ts='if(eq(N,0),0,TS+${late}/TB)'`]
  // Painted over before encoding, so the encoder never sees the removed pictures and nothing of them is in the file.
  // Pictures keep their own times (passthrough, 1 ms steps), and without B-frames no edit list is needed.
  const encode = (late, black) => ['-vf', [`setpts='if(eq(N,0),0,PTS+${late}/TB)'`,
    ...black.map(([a, b]) => `drawbox=c=black:t=fill:enable='between(t,${a.toFixed(3)},${b.toFixed(3)})'`)].join(),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-bf', '0', '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', '-enc_time_base:v', '1:1000']
  const picture = (f, late = 0, black = []) => f.codec === 'h264' && !black.length ? copy(late) : encode(late, black)

  const jobs = []
  if (raw.screen?.codec) {
    const titles = ['Both voices', 'Coach', 'Others']
    jobs.push(['screen.mp4', [...input(raw.screen),
      // The limiter only acts when both talk loudly at once, where the sum would crackle.
      ...(clean ? input(raw.mic) : []), '-filter_complex', (clean
        ? `[0:a:0]${STEADY},pan=mono|c0=c1,asplit[o][others];[1:a:0]${STEADY},pan=mono|c0=c1,asplit[c][coach];[c][o]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95:level=0:latency=1[both]`
        : `[0:a:0]${STEADY},asplit=3[x][y][z];[x]pan=mono|c0=c0+c1,alimiter=limit=0.95:level=0:latency=1[both];[y]pan=mono|c0=c0[coach];[z]pan=mono|c0=c1[others]`),
      '-map', '0:v:0', '-map', '[both]', '-map', '[coach]', '-map', '[others]', ...picture(raw.screen, SCREEN_SOUND_LATE), ...AAC,
      ...titles.flatMap((t, i) => [`-metadata:s:a:${i}`, `title=${t}`, `-metadata:s:a:${i}`, `handler_name=${t}`, `-disposition:a:${i}`, i ? '0' : 'default'])]])
  }
  if (raw.camera?.codec) {
    jobs.push(['camera.mp4', [...input(raw.camera), ...(clean ? input(raw.mic) : []), '-map', '0:v:0', '-map', clean ? '1:a:0' : '0:a:0', '-af', `${STEADY},pan=mono|c0=${clean ? 'c1' : 'c0'}`, ...picture(raw.camera, 0, black), ...AAC]])
  }
  for (const name of ['mic', 'others']) {
    const f = raw[name]
    if (f) jobs.push([`${name}.m4a`, [...input(f), '-map', '0:a:0', '-af', name === 'mic' ? `${STEADY},pan=mono|c0=${clean ? 'c1' : 'c0'}` : f.side ? `${STEADY},pan=mono|c0=${f.side}` : STEADY, ...AAC]])
  }

  // Everything is made under another name and renamed at the very end, so a half-made file never looks finished.
  const part = name => path.join(dir, `unfinished-${name}`)
  const files = []
  try {
    for (const [i, [name, args]] of jobs.entries()) {
      let pictures = Infinity
      await run(ffmpeg, [...args, ...(durationSeconds < length ? ['-t', durationSeconds.toFixed(3)] : []), '-movflags', '+faststart', '-progress', 'pipe:1', part(name)], d => {
        const time = /out_time_us=(\d+)/.exec(d)?.[1], frame = /frame=\s*(\d+)/.exec(d)?.[1]
        if (frame) pictures = Number(frame)
        if (time) onProgress((i + Math.min(1, time / 1e6 / durationSeconds)) / jobs.length)
      })
      if (pictures) files.push(name)   // a video that was cut off before its first picture is left out
    }
    for (const name of files) fs.renameSync(part(name), path.join(dir, name))
  } finally {
    for (const [name] of jobs) fs.rmSync(part(name), { force: true })
  }
  onProgress(1)
  return { files, durationSeconds, cleaned: clean }
}

module.exports = { finishCall }
