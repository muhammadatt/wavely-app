/**
 * A source's peak cache built as its audio arrives, a block at a time: what a
 * streamed import and a streamed render both write, in the shape
 * `computePeakCache` gives ({ samplesPerPx, channels: [min0, max0, …] }).
 */

/** Min and max per `samplesPerPx` samples, per channel, grown as the audio arrives. */
export function peakBuilder(channels, samplesPerPx, expectedFrames) {
  const state = Array.from({ length: channels }, () => ({
    peaks: new Float32Array(Math.max(16, Math.ceil(expectedFrames / samplesPerPx) + 1) * 2),
    buckets: 0, fill: 0, min: 1, max: -1,
  }))
  return {
    add(c, data) {
      const s = state[c]
      for (let i = 0; i < data.length; i++) {
        const v = data[i]
        if (v < s.min) s.min = v
        if (v > s.max) s.max = v
        if (++s.fill === samplesPerPx) this.close(s)
      }
    },
    close(s) {
      if (s.buckets * 2 + 2 > s.peaks.length) {
        const grown = new Float32Array(s.peaks.length * 2)
        grown.set(s.peaks)
        s.peaks = grown
      }
      s.peaks[s.buckets * 2] = s.min
      s.peaks[s.buckets * 2 + 1] = s.max
      s.buckets++
      s.fill = 0
      s.min = 1
      s.max = -1
    },
    finish() {
      return state.map((s) => {
        if (s.fill > 0) this.close(s)
        return s.peaks.slice(0, s.buckets * 2)
      })
    },
  }
}
