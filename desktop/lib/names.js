// Which programs make calls, and what to call them. Windows gives file names (Zoom.exe), a Mac bundle names (us.zoom.xos).
const CALL_APPS = /zoom|teams|chrome|msedge|firefox|brave|opera|vivaldi|^arc\b|thebrowser|safari|webkit\.gpu|edgemac|webex|facetime|slack|skype|discord|whatsapp|telegram/i
const NAMES = { zoom: 'Zoom', teams: 'Teams', webex: 'Webex', slack: 'Slack', skype: 'Skype', discord: 'Discord', whatsapp: 'WhatsApp', telegram: 'Telegram', facetime: 'FaceTime' }

/** "Zoom.exe" → "Zoom". For a browser the titles of the open windows say which call it is. */
function callName(program, windowTitles = []) {
  if (!program) return 'Recording'
  const known = Object.keys(NAMES).find(k => program.toLowerCase().includes(k))
  if (known) return NAMES[known]
  if (windowTitles.some(t => /^Meet\b|Google Meet/.test(t))) return 'Google Meet'
  const site = ['teams', 'zoom', 'webex', 'whatsapp', 'discord', 'slack'].find(k => windowTitles.some(t => new RegExp(`\\b${k}\\b.*(Chrome|Edge|Firefox|Brave|Opera|Vivaldi)`, 'i').test(t)))
  return site ? NAMES[site] : 'Browser call'
}

/** The call's folder, on the computer and in Drive: "2026-12-16 15.30 Zoom". */
function folderName(title, d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())} ${title}`
}

module.exports = { CALL_APPS, callName, folderName }
