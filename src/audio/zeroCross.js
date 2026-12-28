/**
 * Zero crossings: the places where the waveform passes through zero, where an
 * edit leaves the smallest jump.
 *
 * Read on the channel MEAN: two channels rarely cross at the same sample, and
 * the join's own crossfade (joins.js) covers what is left on each. Where the
 * mean is silent and the channels are not (one side inverted), the left is
 * read instead.
 *
 * A position is a sample index `n`: the edge falls BETWEEN samples n − 1 and n.
 * Digital silence is one long crossing.
 */
import { getSegmentOutputEnd } from './operations.js'
import { forEachRun, isSilence, sourceInfo } from './sources.js'
import { holdRegionAudio } from './regionAudio.js'

/** How far a search goes: past the longest half-cycle a voice or a bass has. */
export const ZERO_SEARCH_S = 0.1

/** The timeline's samples [from, from + count), silence outside the file. */
function readMix(segments, from, count, sampleRate) {
  const mix = new Float32Array(count)
  const left = new Float32Array(count)
  for (const seg of segments) {
    if (isSilence(seg)) continue
    const at = Math.round(seg.outputStart * sampleRate)
    const i0 = Math.max(from, at)
    const i1 = Math.min(from + count, Math.round(getSegmentOutputEnd(seg) * sampleRate))
    if (i1 <= i0) continue
    const shift = Math.round(seg.sourceStart * sampleRate) - at
    const n = sourceInfo(seg.sourceBufferId).channels
    for (let ch = 0; ch < n; ch++) {
      // Frames past the source's end are not visited: they stay zero.
      forEachRun(seg.sourceBufferId, ch, i0 + shift, i1 + shift, (data, a, b, srcAt) => {
        const out = srcAt - shift - from
        for (let j = a; j < b; j++) {
          const v = data[j]
          mix[out + j - a] += v / n
          if (ch === 0) left[out + j - a] = v
        }
      })
    }
  }
  return mix.some(v => v !== 0) ? mix : left
}

const crossesAt = (x, i) => (x[i - 1] === 0 && x[i] === 0)
  || (x[i - 1] <= 0 && x[i] > 0) || (x[i - 1] >= 0 && x[i] < 0)

/**
 * The zero crossing to use for an edge at `time`.
 *
 * @param {object[]} segments
 * @param {number} time       seconds
 * @param {'nearest' | 'left' | 'right'} direction  `left` / `right` look that way only
 * @param {object} o
 * @param {number} o.sampleRate
 * @param {number} o.duration  the timeline's length
 * @param {number} [o.reach]   seconds searched each way
 * @param {boolean} [o.step]   true: leave the crossing the edge is already on
 * @returns {number | null}  seconds, or null when there is none in reach
 */
export function zeroCrossingNear(segments, time, direction, { sampleRate, duration, reach = ZERO_SEARCH_S, step = false }) {
  const end = Math.round(duration * sampleRate)
  const n = Math.max(0, Math.min(end, Math.round(time * sampleRate)))
  const span = Math.round(reach * sampleRate)
  const from = n - span - 1
  const x = readMix(segments, from, 2 * span + 2, sampleRate)
  // The file's own ends always count: nothing plays past them to jump from.
  const crosses = p => p === 0 || p === end || (p > 0 && p < end && crossesAt(x, p - from))
  for (let d = step ? 1 : 0; d <= span; d++) {
    if (direction !== 'right' && crosses(n - d)) return (n - d) / sampleRate
    if (direction !== 'left' && crosses(n + d)) return (n + d) / sampleRate
  }
  return null
}

/**
 * `zeroCrossingNear` for a caller that cannot wait (a drag snapping as the
 * pointer moves): when the audio round `time` is not in memory there is no
 * crossing to offer (null), and that audio is asked for, so the pointer's next
 * move finds it. The audio round the playhead and the selection's edges is
 * always in memory; this covers an edge dragged far from where it was.
 */
export function zeroCrossingIfLoaded(segments, time, direction, opts) {
  const reach = (opts.reach ?? ZERO_SEARCH_S) + 2 / opts.sampleRate
  const held = holdRegionAudio(segments, time - reach, time + reach, { why: 'snap' })
  if (!held.resident) {
    held.ready.then(held.release, held.release)
    return null
  }
  try {
    return zeroCrossingNear(segments, time, direction, opts)
  } finally {
    held.release()
  }
}

/**
 * The selection with both edges moved to zero crossings, `inward` or
 * `outward`. An edge already on one, or with none in reach, stays. Null when
 * the edges would meet.
 */
export function selectionToZero(segments, selection, way, opts) {
  const inward = way === 'inward'
  const start = zeroCrossingNear(segments, selection.start, inward ? 'right' : 'left', opts) ?? selection.start
  const end = zeroCrossingNear(segments, selection.end, inward ? 'left' : 'right', opts) ?? selection.end
  return end > start ? { start, end } : null
}
