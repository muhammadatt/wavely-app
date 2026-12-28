/**
 * Smooth joins: the short crossfade put where an edit brings two pieces of
 * audio together, so the jump between them does not click.
 *
 * ⚠ BAKED AT THE EDIT, not applied where the timeline is read. The samples
 * around the join are rendered once into a tiny buffer of their own and spliced
 * in as an ordinary segment, so playback, save, export, the waveform and the
 * render behind every effect all get it with no code of their own, and Undo
 * takes it away with the edit.
 *
 * The two sides overlap over audio the timeline does not play: what was cut
 * away is still in the source buffer, past the end of one piece and before the
 * start of the other. The join therefore keeps its place and the timeline its
 * length. Where a side has nothing there (a digital pause, or a clip that is
 * the whole of its buffer) the audio fades to or from silence instead.
 */
import { v4 as uuidv4 } from 'uuid'
import { recalcOutputStarts, getSegmentDuration, getSegmentOutputEnd } from './operations.js'
import { isSilence, sourceInfo, sourceSamples } from './sources.js'
import { peaksOf, PEAK_SAMPLES } from './monoClip.js'

/** Length of the crossfade. Reasoned: Cool Edit's default, long enough not to click and too short to hear as a fade. */
export const JOIN_MS = 5

/** Shorter than this share of JOIN_MS, an overlap is a click with rounded corners; fade instead. */
const MIN_OVERLAP = 0.25

/** `time` on the sample grid. Off it, two segments' samples cannot line up at their join. */
export function toSample(time, sampleRate) {
  return sampleRate > 0 ? Math.round(time * sampleRate) / sampleRate : time
}

const rise = x => 0.5 - 0.5 * Math.cos(Math.PI * x)

/**
 * The samples that replace the end of `a` and the start of `b`.
 *
 * @returns {{ left: number, right: number, channels: Float32Array[] } | null}
 *   `left` / `right`: samples taken from a's end and b's start (their sum is
 *   the patch's length). Null when there is nothing to smooth.
 */
export function joinPatch(a, b, sampleRate, fileChannels) {
  const A = isSilence(a) ? null : sourceInfo(a.sourceBufferId)
  const B = isSilence(b) ? null : sourceInfo(b.sourceBufferId)
  if (!A && !B) return null
  for (const buf of [A, B]) {
    // A source with no samples has nothing to overlap or fade.
    if (buf && (buf.sampleRate !== sampleRate || !(buf.length > 0))) return null
  }
  const n = Math.round((JOIN_MS / 1000) * sampleRate)
  const half = Math.floor(n / 2)
  const lenA = Math.round(getSegmentDuration(a) * sampleRate)
  const lenB = Math.round(getSegmentDuration(b) * sampleRate)
  const endA = A ? Math.min(A.length, Math.round(a.sourceEnd * sampleRate)) : 0
  const startB = B ? Math.round(b.sourceStart * sampleRate) : 0
  // The same audio carrying on (a split): nothing to join.
  if (A && B && a.sourceBufferId === b.sourceBufferId && endA === startB) return null

  const count = Math.min(fileChannels, Math.max(A?.channels ?? 1, B?.channels ?? 1))
  // A patch reads at most n samples either side of each edge, so only that
  // window of each source is taken (a source is stored in chunks). `da[i]` is
  // A's sample endA + i, `db[i]` B's sample startB + i; i may be negative.
  const around = (seg, edge, ch) => {
    const base = Math.max(0, edge - n)
    const data = sourceSamples(seg.sourceBufferId, ch, base, edge + n)
    return i => data[edge + i - base]
  }
  const make = (length, fill) => Array.from({ length: count }, (_, ch) => {
    const out = new Float32Array(length)
    fill(out, A && around(a, endA, ch), B && around(b, startB, ch))
    return out
  })
  const done = (left, right, channels) =>
    (left + right > 0 && channels.some(c => c.some(v => v !== 0)) ? { left, right, channels } : null)

  if (A && B) {
    const maxLeft = Math.min(lenA, startB)
    const maxRight = Math.min(lenB, A.length - endA)
    // Centred on the join, or as far off centre as the spare audio asks for.
    let left = Math.min(half, maxLeft)
    const right = Math.min(n - left, maxRight)
    left = Math.min(n - right, maxLeft)
    const total = left + right
    if (total >= n * MIN_OVERLAP) {
      return done(left, right, make(total, (out, da, db) => {
        for (let i = 0; i < total; i++) {
          const w = rise((i + 0.5) / total)
          out[i] = da(i - left) * (1 - w) + db(i - left) * w
        }
      }))
    }
  }

  // Out to silence and back in, inside the audio, so a digital pause stays silent.
  const left = A ? Math.min(half, lenA) : 0
  const right = B ? Math.min(half, lenB) : 0
  return done(left, right, make(left + right, (out, da, db) => {
    for (let i = 0; i < left; i++) out[i] = da(i - left) * rise((left - i - 0.5) / left)
    for (let i = 0; i < right; i++) out[left + i] = db(i) * rise((i + 0.5) / right)
  }))
}

/**
 * Smooth the joins at `times` (seconds on the timeline as it is now).
 *
 * @param {(channels: number, length: number, sampleRate: number) => AudioBuffer} makeBuffer
 * @returns {{ segments: object[], added: { id: string, buffer: AudioBuffer, peaks: object }[] }}
 */
export function smoothJoins(segments, times, { sampleRate, channels, makeBuffer }) {
  const added = []
  const near = 0.5 / sampleRate
  let out = segments
  for (const time of times) {
    const i = out.findIndex((seg, k) => k + 1 < out.length && Math.abs(getSegmentOutputEnd(seg) - time) < near)
    if (i < 0) continue
    const a = out[i]
    const b = out[i + 1]
    const patch = joinPatch(a, b, sampleRate, channels)
    if (!patch) continue
    const { left, right } = patch
    const length = left + right
    const buffer = makeBuffer(patch.channels.length, length, sampleRate)
    patch.channels.forEach((data, ch) => buffer.copyToChannel(data, ch))
    const id = uuidv4()
    added.push({ id, buffer, peaks: { samplesPerPx: PEAK_SAMPLES, channels: patch.channels.map(peaksOf) } })
    const pieces = [
      left > 0 ? { ...a, sourceEnd: a.sourceEnd - left / sampleRate } : a,
      { id: uuidv4(), sourceBufferId: id, sourceStart: 0, sourceEnd: length / sampleRate, outputStart: 0 },
      right > 0 ? { ...b, sourceStart: b.sourceStart + right / sampleRate } : b,
    ].filter(seg => getSegmentDuration(seg) > near)
    out = recalcOutputStarts([...out.slice(0, i), ...pieces, ...out.slice(i + 2)])
  }
  return { segments: out, added }
}
