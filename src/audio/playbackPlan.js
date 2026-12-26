/**
 * What to schedule for one pass of playback: a source node per PIECE, where a
 * piece is the part of one segment that lies in one chunk of its source
 * (design: docs/disk-backed-audio-stage-2.md, section 4.4; step 2).
 *
 * Pure: no AudioContext, no effect chain. playback.js starts the nodes;
 * `npm run chunks:check` runs this plan through an OfflineAudioContext and
 * compares the result with the source sample for sample.
 *
 * ⚠ EVERYTHING IS IN WHOLE FRAMES. A source node started between two context
 * frames, or from an offset between two samples, is INTERPOLATED for its whole
 * length (measured in Chromium: a node started 0.6 of a frame late reads 0.16
 * off full-scale noise). One node per segment hid that: the whole segment
 * shifted together. Two nodes meeting inside a segment cannot: each
 * interpolates toward a neighbour sample it does not hold, and the join reads
 * wrong by up to the full signal. So a pass maps the timeline onto context
 * frames once (`shift`, the context frame of timeline frame 0, rounded), and
 * every piece starts on a frame, from a whole sample. Playback is then the
 * source's samples, joins inside a segment included, and starts at most half
 * a frame from where the float times said.
 *
 * "The source's samples" to within 2e-10 of full scale, not always to the bit:
 * the browser turns `when` back into frames by multiplying by the rate, and
 * for about one frame count in ten `n / rate * rate` is not `n` in doubles
 * (no neighbouring double is either), so that node is interpolated by ~1e-12
 * of a frame. Measured in Chromium over 3.2 million samples: at most 1,365
 * differ, by at most 2.3e-10 (-193 dBFS). The old one-node-per-segment
 * scheduling had the same residue (1,846 samples on the same pass).
 *
 * A loop's next pass lands on the frame after this one's last for the same
 * reason: its `at` is this pass's `at` plus a whole number of frames (the loop
 * bounds are on the sample grid), so `shift` moves by exactly that number.
 *
 * ⚠ A SOURCE AT ANOTHER RATE THAN THE CONTEXT (samples autosaved on another
 * output device are resampled on restore, so this should not arise) is
 * resampled by its node, which interpolates across what would be a piece's
 * edge. It is played the old way: one node per segment over the whole source
 * (`whole: true`; playback.js builds the buffer when the source is in several
 * chunks), in seconds.
 */
import { getSegmentDuration } from './operations.js'
import { isSilence, sourceInfo, sourcePieces } from './sources.js'

// ⚠ A piece is scheduled this fraction of a sample SHORT. Pieces that meet
// exactly on a sample made Chrome drop or double one there about every other
// join, by which way the seconds rounded: a click no edit put there. Measured
// against the source over 15 joins: 7 wrong samples without it, none with.
export const SEAM_GUARD_SAMPLES = 1e-4

/**
 * The nodes that play timeline [from, to) starting at context time `at`.
 *
 * @param {object[]} segments
 * @param {number} from   timeline seconds
 * @param {number} to     timeline seconds
 * @param {number} at     context seconds at which `from` sounds
 * @param {number} rate   the context's sample rate
 * @returns {{ buffer?: AudioBuffer, sourceId: string, whole?: boolean, when: number, offset: number, duration: number, endsAt: number }[]}
 *   `when` / `offset` / `duration`: the arguments of `node.start`; `endsAt`:
 *   the context time the piece's audio ends. A `whole` entry has no buffer.
 */
export function planPlayback(segments, from, to, at, rate) {
  const out = []
  // The context frame timeline frame 0 plays at; first and last frame of the pass.
  const shift = Math.round((at - from) * rate)
  const first = Math.round(from * rate)
  const last = Math.round(to * rate)

  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segEnd = seg.outputStart + dur
    // Skip segments entirely before the start or at/beyond the end
    if (segEnd <= from) continue
    if (seg.outputStart >= to) continue
    if (isSilence(seg)) continue

    const id = seg.sourceBufferId
    const info = sourceInfo(id)
    if (info.sampleRate !== rate) {
      const when = at + Math.max(0, seg.outputStart - from)
      // Starting in the middle of a segment reads into it by the same amount.
      const offset = seg.sourceStart + Math.max(0, from - seg.outputStart)
      // Clamp so this node plays neither before `from` nor past `to`.
      const playLen = Math.min(segEnd, to) - Math.max(seg.outputStart, from)
      // A sliver shorter than the seam guard (a float's worth of audio left
      // before `to`) has nothing to play, and a negative duration throws.
      const duration = playLen - SEAM_GUARD_SAMPLES / info.sampleRate
      if (duration > 0) out.push({ sourceId: id, whole: true, when, offset, duration, endsAt: when + playLen })
      continue
    }

    const segFirst = Math.round(seg.outputStart * rate)
    const t0 = Math.max(segFirst, first)
    const t1 = Math.min(Math.round(segEnd * rate), last)
    if (t1 <= t0) continue
    const src0 = Math.round(seg.sourceStart * rate) + (t0 - segFirst)
    for (const piece of sourcePieces(id, src0, src0 + (t1 - t0))) {
      const frames = piece.to - piece.from
      const startFrame = shift + t0 + (piece.at - src0)
      out.push({
        buffer: piece.buffer,
        sourceId: id,
        when: Math.max(0, startFrame) / rate,
        offset: piece.from / rate,
        duration: (frames - SEAM_GUARD_SAMPLES) / rate,
        endsAt: (startFrame + frames) / rate,
      })
    }
  }
  return out
}
