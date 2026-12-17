// Turns a call's two voice files into transcript.md (for people) and transcript.json (for other programs).
// mic.m4a IS the coach, so Gemini only has to tell the other people apart, in others.m4a.
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const run = require('node:util').promisify(execFile)

const MODEL = 'gemini-transcribe-1'     // takes the same request as gemini-3.5-transcribe, its dearer predecessor
const API = 'https://generativelanguage.googleapis.com/v1beta/interactions'
const LANG = 'en'
// A cut near every 13 minutes, at the longest silence within 90 s of it. So no piece is longer than 14.5 minutes:
// Google takes 15 in one request when it tells speakers apart.
const PIECE_S = 780, WINDOW_S = 90
// Quiet this deep for this long is not sent: Google charges for it and counts it in the per-minute limit.
// -50 dB is low on purpose, so a soft voice is never taken for silence. A second is kept on each side.
const SKIP_DB = -50, SKIP_S = 10, PAD_S = 1
const ECHO_S = 0.4      // the same word on both tracks within this time is the speakers heard by the mic

const sleep = ms => new Promise(r => setTimeout(r, ms))
const round = t => Math.round(t * 1000) / 1000

/** The quiet stretches of a file as [from, to], and its length. */
async function listen(ffmpeg, file, db, seconds) {
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af',
    `silencedetect=noise=${db}dB:d=${seconds}`, '-f', 'null', '-'], { maxBuffer: 1 << 28, windowsHide: true })
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr)
  if (!d) throw new Error(`Can't tell how long ${path.basename(file)} is. The file may be damaged.`)
  const quiet = [...stderr.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)]
    .map(m => [Math.max(0, m[1] - m[2]), Number(m[1])])
  return { total: d[1] * 3600 + d[2] * 60 + Number(d[3]), quiet }
}

/** 0, the middle of the longest silence near every 13 minutes, the end. */
function cutPoints(quiet, total) {
  const cuts = [0]
  while (total - cuts.at(-1) > PIECE_S + WINDOW_S) {
    const t = cuts.at(-1) + PIECE_S
    const near = quiet.map(([a, b]) => ({ at: (a + b) / 2, long: b - a })).filter(s => Math.abs(s.at - t) <= WINDOW_S)
    cuts.push(near.length ? near.reduce((x, y) => (y.long > x.long ? y : x)).at : t)
  }
  return [...cuts, total]
}

/** What is left of the file without its long silences, as [from, to]. */
function soundParts(longQuiet, total) {
  const parts = []
  let from = 0
  for (const [a, b] of longQuiet) {
    if (a > 0.1) parts.push([from, a + PAD_S])
    from = total - b > 0.1 ? b - PAD_S : total
  }
  if (from < total) parts.push([from, total])
  return parts
}

/** One file as pieces to send. Each is a list of [from, to] in call time; a piece with no sound is an empty list. */
async function planPieces(ffmpeg, file) {
  const { total, quiet } = await listen(ffmpeg, file, -38, 0.5)
  const parts = soundParts((await listen(ffmpeg, file, SKIP_DB, SKIP_S)).quiet, total)
  const cuts = cutPoints(quiet, total)
  const pieces = cuts.slice(1).map((end, k) => parts
    .map(([a, b]) => [Math.max(a, cuts[k]), Math.min(b, end)].map(t => Math.round(t * 100) / 100))
    .filter(([a, b]) => b > a))
  return { total, pieces }
}

/** The piece's sound as a small MP3, its silences left out. 32 kbit/s: the server counts seconds by it, and takes 4.5 MB at most. */
async function pieceAudio(ffmpeg, file, clips, mp3) {
  const t0 = clips[0][0]
  // Cut into slices of exactly 0.01 s first, so nothing is lost or added at a join and the times stay right.
  const keep = clips.map(([a, b]) => `gte(t,${(a - t0 - 0.005).toFixed(3)})*lt(t,${(b - t0 - 0.005).toFixed(3)})`).join('+')
  await run(ffmpeg, ['-v', 'error', '-y', '-ss', String(t0), '-t', (clips.at(-1)[1] - t0).toFixed(2), '-i', file, '-vn', '-ac', '1',
    '-af', `aresample=16000,asetnsamples=n=160,aselect='${keep}',asetpts=N/SR/TB`,
    '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', mp3], { windowsHide: true })
  return fs.promises.readFile(mp3, 'base64')
}

const requestFor = (audio, tellApart) => ({
  model: MODEL,
  store: false,
  input: [{ type: 'audio', mime_type: 'audio/mp3', data: audio }],
  generation_config: {
    transcription_config: {
      language_codes: [LANG],
      mode: { type: 'verbatim', ...(tellApart && { diarization_mode: 'speaker' }), timestamp_granularities: ['word'] },
    },
  },
})

const secs = v => (v && typeof v === 'object' ? Number(v.seconds || 0) + Number(v.nanos || 0) / 1e9 : parseFloat(v))

/** Where a moment of the sent sound was in the call: how many seconds to add. */
function shiftAt(clips, t) {
  let sent = 0
  for (const [a, b] of clips) {
    if (t < sent + b - a) return a - sent
    sent += b - a
  }
  const [a, b] = clips.at(-1)
  return a - (sent - (b - a))
}

/** The reply's words in call time, each with the punctuation that follows it. Google counts in UTF-8 bytes, not letters. */
function replyWords(reply, clips, tag) {
  const words = []
  for (const c of (reply.steps || []).flatMap(s => s.content || [])) {
    const bytes = Buffer.from(c.text || '')
    const marks = (c.annotations || []).filter(x => x.type === 'word_info')
    marks.forEach((x, i) => {
      const text = x.start_index === undefined ? x.text || ''
        : bytes.subarray(x.start_index, marks[i + 1]?.start_index ?? bytes.length).toString().trim()
      const start = secs(x.start_offset), shift = shiftAt(clips, start)
      if (text) words.push({ text, start: round(start + shift), end: round(secs(x.end_offset) + shift), speaker: `${tag} ${x.speaker ?? '?'}` })
    })
  }
  return words
}

/**
 * Without headphones the mic also hears the others, so their words come back a second time as the coach's.
 * Drops coach words that the others said at the same moment: two or more in a row, or one standing alone.
 * A single shared word inside the coach's own sentence stays. Up to two misheard words between two copies go too,
 * but only if the others said something there; otherwise it was the coach.
 */
function dropEcho(coach, others) {
  const plain = w => w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const off = (w, p) => Math.abs(others[p].start - w.start)
  let from = 0
  const twin = coach.map(w => {
    while (from < others.length && others[from].start < w.start - ECHO_S) from++
    let best = -1
    for (let p = from; p < others.length && others[p].start <= w.start + ECHO_S; p++) {
      if (plain(w) && plain(others[p]) === plain(w) && (best < 0 || off(w, p) < off(w, best))) best = p
    }
    return best
  })
  const echo = new Set()
  let row = []
  const endRow = () => {
    if (!row.length) return
    const a = row[0], b = row.at(-1)
    const alone = (a === 0 || coach[a].start - coach[a - 1].end > 1) && (b === coach.length - 1 || coach[b + 1].start - coach[b].end > 1)
    if (row.length > 1 || alone) for (let i = a; i <= b; i++) echo.add(i)
    row = []
  }
  twin.forEach((p, i) => {
    if (p < 0) return
    if (row.length) {
      const between = i - row.at(-1) - 1
      const apart = coach[i].start - coach[row.at(-1)].end
      if (apart > 2 || between > 2 || p - twin[row.at(-1)] - 1 < between) endRow()
    }
    row.push(i)
  })
  endRow()
  return coach.filter((_, i) => !echo.has(i))
}

/** Caption-sized lines of one speaker: a new one after a sentence (8+ words), a 1 s pause or 20 words. Each is a list of words. */
function linesOf(words) {
  const lines = []
  let cur = []
  words.forEach((w, i) => {
    cur.push(w)
    const next = words[i + 1]
    if (!next || next.speaker !== w.speaker || cur.length >= 20 || next.start - w.end > 1 || (cur.length >= 8 && /[.?!]$/.test(w.text))) {
      lines.push(cur)
      cur = []
    }
  })
  return lines
}

/**
 * Names a person can read for Gemini's labels ("c1 spk:0" = piece 1, its speaker 0). The labels start again in every
 * piece, and nothing says who is who across pieces, so the part is in the name. One other voice all along is "Guest".
 */
function guestNames(words) {
  const byPiece = {}
  for (const { speaker } of words) (byPiece[speaker.split(' ')[0]] ||= new Set()).add(speaker)
  const pieces = Object.entries(byPiece), alone = pieces.every(([, labels]) => labels.size === 1)
  return Object.fromEntries(pieces.flatMap(([c, labels]) => [...labels].map((label, i) =>
    [label, alone ? 'Guest' : `Guest ${i + 1}${pieces.length > 1 ? ` (part ${Number(c.slice(1)) + 1})` : ''}`])))
}

function clock(t) {
  const p = n => String(n).padStart(2, '0'), s = Math.floor(t), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`
}

/** The page a coach reads. A long turn gets a new time every minute. */
function readable(title, date, segments, names) {
  const turns = []
  for (const s of segments) {
    const t = turns.at(-1)
    if (t && t.speaker === s.speaker && s.start - t.start < 60) t.text += ` ${s.text}`
    else turns.push({ ...s })
  }
  const note = Object.values(names).some(n => n.includes('(part')) &&
    '_The other voices are numbered again in each part of the call: "Guest 1" in part 1 and in part 2 may be two people._'
  const body = turns.map(t => `**${names[t.speaker] || t.speaker}** ${clock(t.start)}\n${t.text}`)
  return [`# ${title}`, date, ...(note ? [note] : []), ...(body.length ? body : ['No speech was found in this recording.'])].join('\n\n') + '\n'
}

/** Call folders are named "2026-12-14 15.30 Zoom - Weekly call". */
function titleAndDate(dir, audio) {
  const name = path.basename(path.resolve(dir)), m = /^(\d{4}-\d\d-\d\d) (\d\d)\.(\d\d)(?:\.\d\d)? (.+)$/.exec(name)
  return m ? [m[4], `${m[1]} ${m[2]}:${m[3]}`] : [name, fs.statSync(audio).mtime.toLocaleDateString('en-CA')]
}

/** `send` takes a request body and gives back Gemini's parsed reply. `onProgress({ done, total })` counts pieces. */
async function transcribeCall(dir, { ffmpeg = 'ffmpeg', send, coachName = 'Coach', onProgress = () => {} }) {
  const tracks = ['mic', 'others'].map(name => ({ name, file: path.join(dir, `${name}.m4a`), words: [] })).filter(t => fs.existsSync(t.file))
  if (!tracks.length) throw new Error(`No mic.m4a or others.m4a in ${dir}`)
  for (const t of tracks) Object.assign(t, await planPieces(ffmpeg, t.file))

  const jobs = tracks.flatMap(t => t.pieces.map((clips, k) => ({ t, clips, k }))).filter(j => j.clips.length)
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'transcribe-'))
  // Every answer is paid for, so it is kept until the transcript is written: going offline halfway costs nothing twice.
  const keptFile = path.join(dir, 'transcript.pieces.json')
  let kept = {}
  try { kept = JSON.parse(await fs.promises.readFile(keptFile, 'utf8')) } catch {}
  try {
    for (const [done, { t, clips, k }] of jobs.entries()) {
      onProgress({ done, total: jobs.length })
      const id = `${MODEL} ${t.name} ${JSON.stringify(clips)}`
      const reply = kept[id] || await send(requestFor(await pieceAudio(ffmpeg, t.file, clips, path.join(tmp, 'piece.mp3')), t.name === 'others'))
      if (reply?.status !== 'completed') throw new Error(`Gemini did not finish ${t.name}.m4a, piece ${k + 1}: it answered "${reply?.status}"`)
      if (!kept[id]) {
        kept[id] = reply
        await fs.promises.writeFile(`${keptFile}.part`, JSON.stringify(kept))
        await fs.promises.rename(`${keptFile}.part`, keptFile)
      }
      t.words.push(...replyWords(reply, clips, `c${k}`))
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
  onProgress({ done: jobs.length, total: jobs.length })

  const others = tracks.find(t => t.name === 'others')?.words || []
  const names = guestNames(others)
  const coach = dropEcho(tracks.find(t => t.name === 'mic')?.words || [], others).map(w => ({ ...w, speaker: coachName }))
  // Whole lines are put in order, not words: when two people talk at once, each one's sentence stays in one piece.
  const lines = [...linesOf(coach), ...linesOf(others)].sort((a, b) => a[0].start - b[0].start)
  const segments = lines.map(l => ({ start: l[0].start, end: l.at(-1).end, text: l.map(w => w.text).join(' '), speaker: l[0].speaker }))

  const [title, date] = titleAndDate(dir, tracks[0].file)
  const json = {
    id: path.basename(path.resolve(dir)), title, duration: round(Math.max(...tracks.map(t => t.total))),
    caption_kind: 'asr', caption_lang: LANG, source: `gemini:${MODEL}`,
    speaker_marker_count: segments.filter((s, i) => s.speaker !== segments[i - 1]?.speaker).length,
    segments, words: lines.flat(), fetched_at: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
  }
  const files = { 'transcript.md': readable(title, date, segments, names), 'transcript.json': JSON.stringify(json, null, 1) + '\n' }
  // Temporary names first, so a file with its real name is always a whole one.
  for (const [name, text] of Object.entries(files)) await fs.promises.writeFile(path.join(dir, `${name}.part`), text)
  for (const name of Object.keys(files)) await fs.promises.rename(path.join(dir, `${name}.part`), path.join(dir, name))
  await fs.promises.rm(keptFile, { force: true })
  return { files: Object.keys(files) }
}

/** Sends until it works. Waits and tries again when the other side is busy or the network drops. `go(request)` → a Response. */
function patient(who, go) {
  return async request => {
    for (let attempt = 1; ; attempt++) {
      let status = 0, text
      try {
        const r = await go(request)
        status = r.status
        text = await r.text()
        if (r.ok) return JSON.parse(text)
      } catch (e) {
        if (e.code === 'SIGN_IN_AGAIN') throw e
        if (status >= 200 && status < 300 && e instanceof SyntaxError) throw new Error(`${who} sent an answer that could not be read.`)
        status = 0
        text = e.cause?.message || e.message
      }
      let error = {}
      try { error = JSON.parse(text).error || {} } catch {}
      // My server's own words for "there is no point in trying again".
      if (['SIGN_IN_AGAIN', 'PLAN_ENDED', 'HOURS_USED'].includes(error.code)) throw Object.assign(new Error(error.message), { code: error.code })
      const passing = status === 0 || status === 429 || status >= 500
      if (!passing || attempt === 8) {
        const why = status === 0 ? `Could not reach ${who}` : status === 401 || status === 403 ? `${who} refused the API key`
          : status === 429 ? `${who} is over its limit` : `${who} refused the request (HTTP ${status})`
        // LATER: nothing is wrong with the call, trying again in a while can work.
        throw Object.assign(new Error(`${why}: ${String(error.message || text).slice(0, 800)}`), { code: passing ? 'LATER' : 'REFUSED' })
      }
      // The first paid tier takes about 7 minutes of audio a minute; Google says when the next piece fits.
      const hint = /retry in ([\d.]+)s/.exec(text)
      await sleep(hint ? Math.max(10, Number(hint[1]) + 5) * 1000 : 30_000)
    }
  }
}

/** A `send` that talks to Google with the person's own key: for people who run the app from its source. */
function geminiDirect(apiKey) {
  if (!apiKey) throw new Error('No Gemini API key was given.')
  return patient('Gemini', request => fetch(API, { method: 'POST', headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(900_000) }))
}

/** A `send` through my server (website/api/transcribe.mjs), which holds the key. It gets only the sound. pass() → who is asking. */
function throughServer(base, pass) {
  return patient('the transcript server', async request => {
    const { input: [{ data }], generation_config: { transcription_config: { mode } } } = request
    return fetch(`${base}/transcribe${mode.diarization_mode ? '?apart=1' : ''}`, { method: 'POST', headers: { authorization: `Bearer ${await pass()}`, 'content-type': 'audio/mpeg' },
      body: Buffer.from(data, 'base64'), signal: AbortSignal.timeout(320_000) })
  })
}

module.exports = { transcribeCall, geminiDirect, throughServer }
