// A pretend call, to watch the app work without calling anyone: a throwaway Chrome window that holds the microphone and
// the real webcam for the seconds given, like Google Meet would. Your own Chrome is not touched.
//   node test/staged-call.js --mic 0-60 --cam 5-20,40-60      seconds after the window opens
// Prints what the "call" itself got from the camera, because the recorder must never disturb it.
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1] }
const spans = text => text.split(',').filter(Boolean).map(s => s.split('-').map(Number))
const plan = { mic: spans(arg('mic', '0-60')), cam: spans(arg('cam', '0-60')) }
const end = Math.max(...plan.mic.flat(), ...plan.cam.flat()) + 2
const CHROME = process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

/** Runs in the page. */
async function call({ mic, cam }) {
  const t0 = performance.now(), at = s => new Promise(r => setTimeout(r, Math.max(0, s * 1000 - (performance.now() - t0))))
  const say = o => fetch('/said', { method: 'POST', body: JSON.stringify({ second: Math.round((performance.now() - t0) / 1000), ...o }) })
  const hold = async (kind, list) => {
    for (const [from, to] of list) {
      await at(from)
      try {
        const real = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'videoinput' && /\([0-9a-f]{4}:[0-9a-f]{4}\)$/i.test(d.label))
        const s = await navigator.mediaDevices.getUserMedia(kind === 'mic' ? { audio: true } : { video: { width: 1280, height: 720, ...(real && { deviceId: { exact: real.deviceId } }) } })
        if (kind === 'cam') document.querySelector('video').srcObject = s
        await say({ [kind]: 'on', label: s.getTracks()[0].label })
        const before = document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames, t = performance.now()
        await at(to)
        const pictures = document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames - before
        s.getTracks().forEach(x => x.stop())
        await say({ [kind]: 'off', ...(kind === 'cam' && { picturesASecond: Math.round(pictures / (performance.now() - t) * 10000) / 10 }) })
      } catch (e) { await say({ [kind]: 'failed', error: String(e) }) }
    }
  }
  // Camera names are only given out once a page has been allowed in.
  await navigator.mediaDevices.getUserMedia({ audio: true }).then(s => s.getTracks().forEach(t => t.stop()))
  await Promise.all([hold('mic', mic), hold('cam', cam)])
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-call-'))
const server = http.createServer((req, res) => {
  if (req.method === 'POST') { let b = ''; req.on('data', d => { b += d }).on('end', () => { console.log(new Date().toISOString(), b); res.end() }); return }
  res.setHeader('content-type', 'text/html')
  res.end(`<title>Meet - staged call</title><video autoplay muted style="width:100%"></video><script>(${call})(${JSON.stringify(plan)})</script>`)
}).listen(0, '127.0.0.1', () => {
  const chrome = spawn(CHROME, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--window-size=700,500', `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' })
  setTimeout(() => {
    chrome.kill()
    server.close(); server.closeAllConnections()
    setTimeout(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }), 1500)
  }, (end + 4) * 1000)
})
