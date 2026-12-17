// Draws the app's icon files: the mark from lib/icon.js, light on a dark tile. Run: npm run icons (only when it changes)
const { app, nativeImage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

/** margin: a Mac icon keeps free space around its tile, a Windows one fills the square. */
function draw(size, margin) {
  const px = Buffer.alloc(size * size * 4), c = (size - 1) / 2, half = size / 2 - margin, round = half * 0.45
  const inside = d => Math.max(0, Math.min(1, 0.5 - d))
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const qx = Math.abs(x - c) - half + round, qy = Math.abs(y - c) - half + round
      const tile = inside(Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - round)
      const d = Math.hypot(x - c, y - c), ring = inside(Math.abs(d - half * 0.5) - half * 0.065), dot = inside(d - half * 0.24)
      const m = Math.max(ring, dot), mix = (dark, lightOne) => Math.round((dark + (lightOne - dark) * m) * tile)
      px.set([mix(0x1b, 0xf3), mix(0x18, 0xf2), mix(0x15, 0xf0), Math.round(255 * tile)], (y * size + x) * 4)
    }
  }
  return nativeImage.createFromBitmap(px, { width: size, height: size }).toPNG()
}
app.whenReady().then(() => {
  fs.writeFileSync(path.join(__dirname, 'icon.png'), draw(1024, 0))
  fs.writeFileSync(path.join(__dirname, 'icon-mac.png'), draw(1024, 100))
  // The Microsoft Store's copy: Start, taskbar, Store. The wide one is never shown on Windows 11, but has to be there.
  const store = path.join(__dirname, 'appx'), save = (name, png) => fs.writeFileSync(path.join(store, `${name}.png`), png)
  fs.mkdirSync(store, { recursive: true })
  for (const [name, size] of [['StoreLogo', 50], ['Square150x150Logo', 150], ['Square44x44Logo', 44]]) for (const x of [1, 2]) save(`${name}.scale-${x}00`, draw(size * x, size > 100 ? 30 * x : 0))
  for (const size of [16, 24, 32, 48, 256]) for (const look of ['', '_altform-unplated', '_altform-lightunplated']) save(`Square44x44Logo.targetsize-${size}${look}`, draw(size, 0))
  const wide = Buffer.alloc(310 * 150 * 4), mark = nativeImage.createFromBuffer(draw(90, 0)).toBitmap()
  for (let y = 0; y < 90; y++) mark.copy(wide, ((y + 30) * 310 + 110) * 4, y * 90 * 4, (y + 1) * 90 * 4)
  save('Wide310x150Logo.scale-100', nativeImage.createFromBitmap(wide, { width: 310, height: 150 }).toPNG())
  app.quit()
})
