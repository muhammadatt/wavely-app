import { hzToFrac } from './dsp/spectrogram.js'

/**
 * The frequency marks of the spectral view: `[{ hz, label, frac }]`, frac
 * 0 = a lane's bottom and 1 = its top. Fewer when two lanes share the height.
 */
const LOG_HZ = [50, 100, 200, 500, 1000, 2000, 5000, 10000]
const LOG_HZ_FEW = [100, 1000, 10000]

export function hzLabel(hz) {
  return hz >= 1000 ? `${hz / 1000}k` : String(hz)
}

export function spectralTicks(scale, sampleRate, lanes = 1) {
  let marks
  if (scale === 'log') {
    marks = lanes > 1 ? LOG_HZ_FEW : LOG_HZ
  } else {
    const nyquist = sampleRate / 2
    const step = (nyquist > 30000 ? 10000 : 5000) * (lanes > 1 ? 2 : 1)
    marks = []
    for (let hz = step; hz < nyquist; hz += step) marks.push(hz)
  }
  return marks
    .map(hz => ({ hz, label: hzLabel(hz), frac: hzToFrac(scale, sampleRate, hz) }))
    .filter(t => t.frac > 0.03 && t.frac < 0.97)
}
