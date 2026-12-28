/**
 * What to schedule for one pass of playback: a source node per PIECE, where a
 * piece is the part of one segment that lies in one chunk of its source
 * (design: docs/disk-backed-audio-stage-2.md, section 4.4; step 2).
 *
 * Pure: no AudioContext, no effect chain, and `planPieces` touches no audio,
 * so a pass can be planned while some of its chunks are still on disk. The
 * scheduler (playbackScheduler.js) starts the nodes a few seconds ahead of the
 * clock; `npm run chunks:check` and `playback:check` run the result through
 * an OfflineAudioContext and compare it with the source sample for sample.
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
import { EvictedBufferError } from '../platform/bufferStore.js'
import { chunkBuffer, chunkCount, chunkRuns, isSilence, sourceInfo } from './sources.js'

// ⚠ A piece is scheduled this fraction of a sample SHORT. Pieces that meet
// exactly on a sample made Chrome drop or double one there about every other
// join, by which way the seconds rounded: a click no edit put there. Measured
// against the source over 15 joins: 7 wrong samples without it, none with.
export const SEAM_GUARD_SAMPLES = 1e-4

/**
 * The pieces that play timeline [from, to) starting at context time `at`, in
 * timeline order, WITHOUT their audio: each names the chunk it plays.
 *
 * @param {object[]} segments
 * @param {number} from   timeline seconds
 * @param {number} to     timeline seconds
 * @param {number} at     context seconds at which `from` sounds
 * @param {number} rate   the context's sample rate
 * @param {number} [shift] the context frame timeline frame 0 plays at. Pass the
 *   `shift` of the pass a re-plan continues, so both land on the same frames.
 * @returns {{ sourceId: string, chunk: number, lastChunk: number, whole?: boolean,
 *   when: number, offset: number, duration: number, endsAt: number, tl: number, tlEnd: number }[]}
 *   `when` / `offset` / `duration`: the arguments of `node.start`; `endsAt`:
 *   the context time the piece's audio ends; `tl` / `tlEnd`: the timeline
 *   seconds it covers. `chunk`..`lastChunk` are the chunks it needs in memory:
 *   one, or every chunk of the source for a `whole` piece.
 */
export function planPieces(segments, from, to, at, rate, shift = Math.round((at - from) * rate)) {
  const out = []
  // First and last timeline frame of the pass.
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
      const tl = Math.max(seg.outputStart, from)
      const when = at + Math.max(0, seg.outputStart - from)
      // Starting in the middle of a segment reads into it by the same amount.
      const offset = seg.sourceStart + Math.max(0, from - seg.outputStart)
      // Clamp so this node plays neither before `from` nor past `to`.
      const playLen = Math.min(segEnd, to) - tl
      // A sliver shorter than the seam guard (a float's worth of audio left
      // before `to`) has nothing to play, and a negative duration throws.
      const duration = playLen - SEAM_GUARD_SAMPLES / info.sampleRate
      if (duration > 0) {
        out.push({ sourceId: id, chunk: 0, lastChunk: chunkCount(id) - 1, whole: true, when, offset, duration, endsAt: when + playLen, tl, tlEnd: tl + playLen })
      }
      continue
    }

    const segFirst = Math.round(seg.outputStart * rate)
    const t0 = Math.max(segFirst, first)
    const t1 = Math.min(Math.round(segEnd * rate), last)
    if (t1 <= t0) continue
    const src0 = Math.round(seg.sourceStart * rate) + (t0 - segFirst)
    for (const run of chunkRuns(id, src0, src0 + (t1 - t0))) {
      const frames = run.to - run.from
      const tlFrame = t0 + (run.at - src0)
      const startFrame = shift + tlFrame
      out.push({
        sourceId: id,
        chunk: run.chunk,
        lastChunk: run.chunk,
        when: Math.max(0, startFrame) / rate,
        offset: run.from / rate,
        duration: (frames - SEAM_GUARD_SAMPLES) / rate,
        endsAt: (startFrame + frames) / rate,
        tl: tlFrame / rate,
        tlEnd: (tlFrame + frames) / rate,
      })
    }
  }
  return out
}

/**
 * The same pass with each piece's AudioBuffer attached: what one node per
 * piece is started with. Throws an EvictedBufferError when a chunk is out of
 * memory. A `whole` entry has no buffer (playback.js builds it).
 *
 * @returns {{ buffer?: AudioBuffer, sourceId: string, whole?: boolean, when: number, offset: number, duration: number, endsAt: number }[]}
 */
export function planPlayback(segments, from, to, at, rate) {
  return planPieces(segments, from, to, at, rate).map((piece) => {
    const { sourceId, when, offset, duration, endsAt } = piece
    if (piece.whole) return { sourceId, whole: true, when, offset, duration, endsAt }
    const buffer = chunkBuffer(sourceId, piece.chunk)
    if (!buffer) throw new EvictedBufferError(sourceId)
    return { buffer, sourceId, when, offset, duration, endsAt }
  })
}
