// node --test desktop/test/finish.test.js    Makes small call folders with ffmpeg (on PATH) and finishes them.
const test = require('node:test')
const assert = require('node:assert')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { finishCall } = require('../lib/finish.js')

const T0 = 1_800_000_000_000
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e9 })

// One 20-second "world" every file is a piece of: two voices (noise that swells unevenly, so no two moments sound alike),
// and a blue picture that is white from 13 to 14 s and red from 15 to 16 s.
const voice = (seed, k) => `anoisesrc=seed=${seed}:r=48000:d=20:a=0.5,volume='0.02+0.9*abs(sin(t*t*${k}))':eval=frame`
const WORLD = ['-f', 'lavfi', '-i', voice(1, 1.7), '-f', 'lavfi', '-i', voice(2, 1.1), '-f', 'lavfi', '-i',
  "color=blue:s=320x240:r=25:d=20,drawbox=c=white:t=fill:enable='between(t,13,13.99)',drawbox=c=red:t=fill:enable='between(t,15,15.99)'"]
const H264 = ['-c:v', 'libx264', '-profile:v', 'baseline', '-g', '250']

/** A call folder. `begins` = the second of the world each file starts at; `late` = how late its clock says so, in ms. */
function call(t, begins, { late = {}, video = H264, ext = 'mkv' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const streams = {}
  for (const [name, at] of Object.entries(begins)) {
    const isVideo = name === 'screen' || name === 'camera', file = `${name}.${isVideo ? ext : 'webm'}`
    ffmpeg(...WORLD, ...(isVideo ? ['-filter_complex', '[0][1]amerge[a]', '-map', '2:v', '-map', '[a]', ...video] : ['-map', name === 'mic' ? '0:a' : '1:a']),
      '-c:a', 'libopus', '-b:a', '192k', '-ss', String(at), path.join(dir, file))
    streams[name] = { file, startedAt: T0 + at * 1000 + (late[name] || 0) }
  }
  const save = () => fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ startedAt: T0, streams }))
  save()
  return { dir, streams, save, file: name => path.join(dir, name) }
}

const pcm = (file, track = 0) => {
  const b = ffmpeg('-i', file, '-map', `0:a:${track}`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-')
  return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))
}
/** How many ms later than in a the same sound comes in b, around second `at`. */
function lag(a, b, at) {
  let best = 0, ms = NaN
  for (let s = -8000; s <= 8000; s += 4) {
    let ab = 0, bb = 0, aa = 0
    for (let i = at * 8000; i < at * 8000 + 4000; i++) { ab += a[i] * b[i + s]; aa += a[i] ** 2; bb += b[i + s] ** 2 }
    if (ab / Math.sqrt(aa * bb) > best) { best = ab / Math.sqrt(aa * bb); ms = s / 8 }
  }
  assert.ok(best > 0.5, `no match at ${at} s`)
  return ms
}
/** The picture's colour 25 times a second: b(lue), w(hite), r(ed) or . for black. */
const colours = file => {
  const b = ffmpeg('-i', file, '-vf', 'fps=25,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')
  return Array.from({ length: b.length / 3 }, (_, i) => [b[i * 3] > 60, b[i * 3 + 1] > 60, b[i * 3 + 2] > 60])
    .map(([r, g, bl]) => r && g && bl ? 'w' : r ? 'r' : bl ? 'b' : g ? 'g' : '.').join('')
}
const near = (ms, what) => assert.ok(Math.abs(ms) <= 40, `${what}: ${ms} ms`)

test('all four files share one time 0, whatever the clock said', async t => {
  const c = call(t, { screen: 1.0, camera: 2.34, mic: 0.88, others: 1.03 }, { late: { screen: 1200, camera: 300 } })
  const seen = []
  const r = await finishCall(c.dir, { onProgress: p => seen.push(p) })
  assert.deepStrictEqual(r.files, ['screen.mp4', 'camera.mp4', 'mic.m4a', 'others.m4a'])
  assert.ok(Math.abs(r.durationSeconds - 19.12) < 0.1, `${r.durationSeconds}`)
  assert.ok(seen.at(-1) === 1 && seen.every((p, i) => !i || p >= seen[i - 1]), `${seen}`)
  const mic = pcm(c.file('mic.m4a')), others = pcm(c.file('others.m4a'))
  for (const at of [3, 16]) {
    near(lag(mic, pcm(c.file('screen.mp4'), 1), at), 'coach in screen.mp4')
    near(lag(others, pcm(c.file('screen.mp4'), 2), at), 'others in screen.mp4')
    near(lag(mic, pcm(c.file('camera.mp4')), at), 'camera.mp4')
  }
  // The white flash: 13 s in the world, 12.12 s after the earliest file began.
  for (const f of ['screen.mp4', 'camera.mp4']) near(colours(c.file(f)).indexOf('w') * 40 - 12120, `flash in ${f}`)
  // ffmpeg says it all on stderr, and ends in an error because it was given nothing to make. (No ffprobe: we don't ship it.)
  const said = spawnSync('ffmpeg', ['-hide_banner', '-i', c.file('screen.mp4')], { encoding: 'utf8' }).stderr
  assert.deepStrictEqual([...said.matchAll(/handler_name\s*: (Both voices|Coach|Others)/g)].map(m => m[1]), ['Both voices', 'Coach', 'Others'])
})

test('a cut camera is black there and in step after it; a camera that came on late is black before', async t => {
  const c = call(t, { screen: 1, camera: 6, mic: 1, others: 1 }, { late: { screen: 1000, camera: 1000 } })
  await finishCall(c.dir, { cuts: { camera: [{ from: T0 + 15000, to: T0 + 16000 }] } })
  const seen = colours(c.file('camera.mp4'))                  // in seconds: the world minus 1
  assert.ok(!seen.includes('r'), 'a removed picture is in the file')
  assert.match(seen.slice(0, 4.9 * 25), /^\.+$/)
  assert.match(seen.slice(5.2 * 25, 11.9 * 25), /^b+$/)
  near(seen.indexOf('w') * 40 - 12000, 'flash')
  assert.match(seen.slice(12.6 * 25, 16.4 * 25), /^\.+$/)     // the cut and its margin
  assert.match(seen.slice(16.6 * 25, 18.5 * 25), /^b+$/)
  near(lag(pcm(c.file('mic.m4a')), pcm(c.file('camera.mp4')), 14), 'the voice goes on in the cut')
  await assert.rejects(finishCall(c.dir, { cuts: { camera: [{ from: T0 + 15000 }] } }), /not a stretch/)
})

test('what was recorded after the call ended is not in the files', async t => {
  const c = call(t, { screen: 1, camera: 1, mic: 1, others: 1 })
  const { files, durationSeconds } = await finishCall(c.dir, { until: T0 + 11_500 })   // the world turns white at 13, red at 15
  near((durationSeconds - 12.5) * 1000, 'length')                                       // 10.5 s of call and 2 s for the last word
  for (const f of ['screen.mp4', 'camera.mp4']) assert.ok(!colours(c.file(f)).includes('r'), f)
  for (const f of files) near((pcm(c.file(f)).length / 8000 - durationSeconds) * 1000, f)
})

test('after a crash: files cut off mid-write, one empty, no session.json', async t => {
  const c = call(t, { screen: 1, camera: 1.5, mic: 0.9, others: 1 }, { video: ['-c:v', 'libvpx', '-b:v', '500k'], ext: 'webm' })
  for (const f of ['screen.webm', 'camera.webm', 'mic.webm']) fs.truncateSync(c.file(f), Math.floor(fs.statSync(c.file(f)).size * 0.6))
  fs.truncateSync(c.file('others.webm'), 0)
  fs.rmSync(c.file('session.json'))
  for (let again = 0; again < 2; again++) assert.deepStrictEqual((await finishCall(c.dir)).files, ['screen.mp4', 'camera.mp4', 'mic.m4a'])
  near(lag(pcm(c.file('mic.m4a')), pcm(c.file('camera.mp4')), 4), 'camera.mp4')
  for (const f of ['screen.mp4', 'camera.mp4']) assert.match(colours(c.file(f)), /^b{150,}/)
  assert.deepStrictEqual(fs.readdirSync(c.dir).sort(), ['camera.mp4', 'camera.webm', 'mic.m4a', 'mic.webm', 'others.webm', 'screen.mp4', 'screen.webm'])
})

test('a camera that failed and a silent far side: the rest is still finished', async t => {
  const c = call(t, { screen: 1, mic: 0.9 })
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '19', '-c:a', 'libopus', c.file('others.webm'))
  c.streams.camera = { error: 'NotReadableError: Device in use' }
  c.streams.others = { file: 'others.webm', startedAt: T0 + 1000 }
  c.save()
  assert.deepStrictEqual((await finishCall(c.dir)).files, ['screen.mp4', 'mic.m4a', 'others.m4a'])
})

/** A call where the other side talks from 2 to 9 s and the coach from 11 to 18. `leak`: how much of the others the plain microphone hears. */
function talk(t, leak) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const burst = (seed, k, a, b) => `anoisesrc=seed=${seed}:r=48000:d=20:a=0.5,volume='between(t,${a},${b})*(0.05+0.6*abs(sin(t*t*${k})))':eval=frame`
  const make = (graph, file, ...more) => ffmpeg('-f', 'lavfi', '-i', burst(1, 1.7, 11, 18), '-f', 'lavfi', '-i', burst(2, 1.1, 2, 9), '-f', 'lavfi', '-i', 'anoisesrc=seed=3:r=48000:d=20:a=0.002',
    '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=25:d=20', '-filter_complex', `[0]asplit[c1][c2];[1]asplit[o1][o2];[2]asplit[r1][r2];[o1]volume=${leak}[l];[c1][l][r1]amix=3:normalize=0[plain];[c2][r2]amix=2:normalize=0[clean];${graph}`, ...more, '-c:a', 'libopus', '-b:a', '256k', path.join(dir, file))
  make('[plain][clean]amerge[a];[o2]anullsink', 'mic.webm', '-map', '[a]')
  make('[o2]anull[a];[plain]anullsink;[clean]anullsink', 'others.webm', '-map', '[a]')
  for (const v of ['screen', 'camera']) make('[plain][o2]amerge[a];[clean]anullsink', `${v}.mkv`, '-map', '3:v', '-map', '[a]', ...H264)
  return dir
}
const loud = (x, from, to) => { let s = 0; for (let i = from * 8000; i < to * 8000; i++) s += x[i] ** 2; return 10 * Math.log10(s / ((to - from) * 8000) + 1) }

test('without headphones the others are taken out of the coach\'s voice in every file, and the coach stays', async t => {
  const dir = talk(t, 0.6), r = await finishCall(dir), at = f => path.join(dir, f)
  assert.strictEqual(r.cleaned, true)
  for (const [f, track] of [['mic.m4a', 0], ['camera.mp4', 0], ['screen.mp4', 1]]) {
    const x = pcm(at(f), track)
    assert.ok(loud(x, 12, 17) - loud(x, 3, 8) > 30, `${f}: the others are still in it`)
    near(lag(pcm(at('mic.m4a')), x, 14), f)
  }
  const both = pcm(at('screen.mp4'), 0), others = pcm(at('screen.mp4'), 2)
  assert.ok(loud(both, 3, 8) > 50 && loud(both, 12, 17) > 50 && loud(others, 3, 8) - loud(others, 12, 17) > 30)
  near(lag(pcm(at('others.m4a')), both, 5), 'the others in the mix')
})

test('with headphones the microphone is used as it is', async t => {
  assert.strictEqual((await finishCall(talk(t, 0))).cleaned, false)
})
