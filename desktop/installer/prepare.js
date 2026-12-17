// Runs before every installer is built: puts the Google client in, and checks that ffmpeg is there and the one that was
// tested. electron-builder only warns when a file is missing, and an app without ffmpeg records calls it can't finish.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const root = path.join(__dirname, '..')

if (process.platform === 'win32') {      // the Mac's two are checked in mac/build.sh
  const file = path.join(root, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe')
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  if (hash !== '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00') throw new Error(`not the ffmpeg.exe that was tested: ${hash}`)
}

// keys.json is not in Git. From the environment (GitHub) or ../.env. Only these two: a Gemini key must never be in here,
// anyone could take it out of the app.
try { process.loadEnvFile(path.join(root, '..', '.env')) } catch {}
const keys = Object.fromEntries(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].map(k => [k, process.env[k] || '']))
fs.writeFileSync(path.join(root, 'keys.json'), JSON.stringify(keys))
console.log(keys.GOOGLE_CLIENT_ID ? 'Google client: included' : 'Google client: MISSING, Google Drive will be off in this copy')
