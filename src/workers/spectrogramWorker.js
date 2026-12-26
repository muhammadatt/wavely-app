/**
 * The spectral view's worker: frames in, a tile of bytes per channel out
 * (dsp/spectrogram.js). One long-lived worker, replies matched by `id`.
 */
import { spectrogramTile } from '../audio/dsp/spectrogram.js'

self.onmessage = (e) => {
  const { id, frames, ...shape } = e.data
  try {
    const tiles = frames.map(f => spectrogramTile(f, shape))
    self.postMessage({ id, tiles }, tiles.map(t => t.buffer))
  } catch (err) {
    self.postMessage({ id, error: err.message })
  }
}
