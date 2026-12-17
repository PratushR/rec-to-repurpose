// How much of the other person's voice is left in the microphone's track on a laptop without headphones, with and without
// Chromium's echo canceller for everything the computer plays.   npx electron test/speaker-test.js [--silent]
// The "other person" is Windows' own computer voice, spoken by another program, as a call app would be.
// Results: .tmp/speaker-test/ (normal.webm, cleaned.webm, result.json). --silent: the computer voice is muted
// and the window hidden (tries only the plumbing, in a folder of its own).
const { app, BrowserWindow, ipcMain, session } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const SILENT = process.argv.includes('--silent')
const OUT = path.join(__dirname, '..', '..', '.tmp', SILENT ? 'speaker-test-silent' : 'speaker-test')
const TEXT = 'Last month I raised my prices, and I was sure that everybody would leave. Nobody did. Two people even thanked me, because they finally took the work seriously. What would you tell somebody who is still afraid of doing that?'
app.setPath('userData', path.join(OUT, 'data'))
ipcMain.handle('speak', () => new Promise(done => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Volume = ${SILENT ? 0 : 100}; $s.Speak('${TEXT}')`], { windowsHide: true })
  p.on('exit', done); p.on('error', done)
}))
ipcMain.handle('save', (_e, name, data) => {
  fs.writeFileSync(path.join(OUT, path.basename(name)), typeof data === 'string' ? data : Buffer.from(data))
  if (SILENT && name === 'result.json') setTimeout(() => app.quit(), 500)      // a hidden window is closed by nobody
})
app.whenReady().then(() => {
  fs.mkdirSync(OUT, { recursive: true })
  session.defaultSession.setPermissionRequestHandler((_w, _p, answer) => answer(true))
  const w = new BrowserWindow({ show: !SILENT, width: 620, height: 520, autoHideMenuBar: true, title: 'Speaker test', webPreferences: { nodeIntegration: true, contextIsolation: false, additionalArguments: process.argv.filter(a => a === '--silent') } })   // our own page, no web content
  w.loadFile(path.join(__dirname, 'speaker-test.html'))
})
app.on('window-all-closed', () => app.quit())
