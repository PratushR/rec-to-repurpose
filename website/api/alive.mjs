// Once a day (vercel.json): the free database is put to sleep after a week in which nobody uses it.
import { answer, Refusal } from './_lib.mjs'

export const GET = answer(async request => {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) throw new Refusal(401, 'REFUSED', 'No.')
  const key = process.env.SUPABASE_SECRET_KEY
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/accounts?select=google_id&limit=1`, { headers: { apikey: key, authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`database: ${r.status}`)
  return { alive: true }
})
