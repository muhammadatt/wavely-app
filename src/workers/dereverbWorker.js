/**
 * Dereverb's worker: one WPE job at a time (see src/audio/dereverbApply.js).
 *   { id, op: 'bins', x, cfg, f0, f1 } → { id, re, im, frames }
 *   { id, op: 'synth', re, im, frames, length, cfg } → { id, y }
 * A 'bins' job posts { id, type: 'progress', bins, frames } (bins solved so
 * far) every PROGRESS_BINS bins, so even one short block moves the bar. Errors come back as { id, error }.
 */
import { istftBins, stftBins, wpeBin, wpeWork } from '../audio/dsp/wpe.js'

const PROGRESS_BINS = 16

self.onmessage = (e) => {
  const { id, op } = e.data
  try {
    if (op === 'bins') {
      const { x, cfg, f0, f1 } = e.data
      const { re, im, frames } = stftBins(x, cfg, f0, f1)
      const work = wpeWork(cfg.taps, frames)
      for (let f = f0; f < f1; f++) {
        wpeBin(re, im, (f - f0) * frames, frames, cfg, work)
        const done = f - f0 + 1
        if (done % PROGRESS_BINS === 0 && f + 1 < f1) self.postMessage({ id, type: 'progress', bins: done, frames })
      }
      self.postMessage({ id, re, im, frames }, [re.buffer, im.buffer])
    } else if (op === 'synth') {
      const { re, im, frames, length, cfg } = e.data
      const y = istftBins(re, im, frames, length, cfg)
      self.postMessage({ id, y }, [y.buffer])
    } else {
      throw new Error(`unknown dereverb op ${op}`)
    }
  } catch (err) {
    self.postMessage({ id, error: err?.message ?? String(err) })
  }
}
