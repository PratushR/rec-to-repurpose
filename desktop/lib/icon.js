// The app's mark, a ring with a dot, drawn here in any size and colour: no image files to keep in step.
const { nativeImage } = require('electron')

function icon(size, colour) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(colour.slice(i, i + 2), 16))
  const px = Buffer.alloc(size * size * 4), c = (size - 1) / 2, edge = d => Math.max(0, Math.min(1, d + 0.5))
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c)
      const a = Math.max(edge(size * 0.47 - d) * edge(d - size * 0.36), edge(size * 0.22 - d))
      px.set([b * a, g * a, r * a, 255 * a].map(Math.round), (y * size + x) * 4)      // blue first, and dimmed by its own opacity
    }
  }
  return nativeImage.createFromBitmap(px, { width: size, height: size, scaleFactor: size === 32 ? 2 : 1 })
}

module.exports = { icon }
