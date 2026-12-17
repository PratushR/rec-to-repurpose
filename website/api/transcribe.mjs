// POST an MP3 of one voice track, 32 kbit/s, up to 15 minutes → Gemini's answer, word for word. ?apart=1 tells speakers apart.
// The sound passes through: it is not stored and not logged. The Gemini key never leaves the server.
import { answer, db, LIMIT_S, mayTranscribe, Refusal, visit, whoIs } from './_lib.mjs'

const BYTES_A_SECOND = 4000            // 32 kbit/s, set in desktop/lib/transcribe.js
const MOST = 930 * BYTES_A_SECOND      // Vercel takes 4.5 MB a request; Google 15 minutes when it tells speakers apart

// The same request as requestFor() in desktop/lib/transcribe.js. Built here, so the key can be used for nothing else.
const requestFor = (audio, apart) => ({
  model: 'gemini-transcribe-1', store: false,
  input: [{ type: 'audio', mime_type: 'audio/mp3', data: audio }],
  generation_config: { transcription_config: { language_codes: ['en'], mode: { type: 'verbatim', ...(apart && { diarization_mode: 'speaker' }), timestamp_granularities: ['word'] } } },
})

export const POST = answer(async request => {
  const person = await whoIs(request)
  if (!mayTranscribe(await visit(person, true))) throw new Refusal(402, 'PLAN_ENDED', 'There is no plan for this account.')
  const audio = Buffer.from(await request.arrayBuffer())
  if (audio.length < 100 || audio.length > MOST) throw new Refusal(413, 'REFUSED', 'This piece of sound has the wrong size.')
  // ponytail: length from the size, so a changed app could send thinner sound and get more hours. Read the MP3's own header if that happens.
  const seconds = Math.ceil(audio.length / BYTES_A_SECOND)
  if (!await db('use_seconds', { p_id: person.id, p_seconds: seconds, p_limit: LIMIT_S })) throw new Refusal(402, 'HOURS_USED', 'The hours of this month are used.')
  let done = false
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST', headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(requestFor(audio.toString('base64'), new URL(request.url).searchParams.has('apart'))), signal: AbortSignal.timeout(280_000),
    }).catch(() => { throw new Refusal(503, 'LATER', 'Google can’t be reached.') })
    const body = await r.json().catch(() => ({}))
    if (!r.ok) {
      const said = String(body.error?.message || '').slice(0, 500)
      console.error(`Gemini ${r.status}: ${said}`)
      // A refused key or an unpaid bill is mine to fix, not the coach's: their call waits for it.
      if (r.status === 429 || r.status >= 500 || r.status === 401 || r.status === 403) throw new Refusal(503, 'LATER', `Google is busy. ${/retry in [\d.]+s/.exec(said)?.[0] || ''}`)
      throw new Refusal(422, 'REFUSED', 'Google refused this piece of sound.')
    }
    done = body.status === 'completed'
    return body
  } finally {
    if (!done) await db('use_seconds', { p_id: person.id, p_seconds: -seconds, p_limit: LIMIT_S }).catch(e => console.error(e.message))
  }
})
