// The small programs that ask the system what JavaScript can't: who holds a microphone, who uses a camera, and on Windows
// the camera's pictures. Sources: win/*.cs and mac/call-users.swift.
// Each one ends when its stdin closes, so none is left behind if the app crashes.
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const path = require('node:path')

// In the installed app these lie beside the packed code, because a program inside a package can't be started.
const helper = name => path.join(__dirname, '..', process.platform === 'win32' ? 'win' : 'mac', 'bin', name).replace('app.asar', 'app.asar.unpacked')

/** "1797423615302 chrome.exe|Zoom.exe" → ['chrome.exe', 'Zoom.exe'] */
const parseUsers = line => line.slice(line.indexOf(' ') + 1).trim().split('|').filter(Boolean)

/**
 * Keeps the helper for 'mic' or 'cam' running and remembers its last answer: { users: [...] }, or users: null when it
 * doesn't run at all. If it dies mid-call the last answer stands until the new one speaks, so nothing is cut by it.
 */
function watchUsers(what, log) {
  const [name, args] = process.platform === 'win32' ? [`${what}-users.exe`, []] : ['call-users', [what]]
  const answer = { users: null }
  let failures = 0
  const begin = () => {
    const p = spawn(helper(name), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    p.on('error', e => { log(`${name} ${what} can't start: ${e.message}`); again() })
    p.on('exit', code => { log(`${name} ${what} ended (${code})`); again() })
    readline.createInterface({ input: p.stdout }).on('line', line => { failures = 0; answer.users = parseUsers(line) })
  }
  const again = () => {
    if (++failures > 3) answer.users = null
    setTimeout(begin, Math.min(60_000, 1000 * 2 ** failures)).unref()
  }
  begin()
  return answer
}

/** Cuts the camera helper's output back into pictures: each is a 4-byte length and a JPEG. Returns the bytes left over. */
function takePictures(buf, each) {
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const end = 4 + buf.readUInt32LE(0)
    each(buf.subarray(4, end))
    buf = buf.subarray(end)
  }
  return buf
}

/** Reads a camera beside the call app, never instead of it (win/cam-share.cs). Returns stop(). */
function readCamera(label, onPicture, log) {
  const p = spawn(helper('cam-share.exe'), [label || ''], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const ended = new Promise(done => { p.on('error', e => { log(`camera: ${e.message}`); done() }); p.on('exit', done) })
  let left = Buffer.alloc(0), stopped = false
  p.stdin.on('error', () => {})
  p.stdout.on('data', d => { left = takePictures(left.length ? Buffer.concat([left, d]) : d, jpeg => { if (!stopped) onPicture(jpeg) }) })
  readline.createInterface({ input: p.stderr }).on('line', line => log(`camera: ${line}`))
  return () => { stopped = true; p.stdin.end(); return Promise.race([ended, new Promise(r => setTimeout(r, 5000))]) }
}

module.exports = { watchUsers, readCamera, parseUsers, takePictures }
