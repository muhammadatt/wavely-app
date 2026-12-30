/**
 * Whole-region measurements, remembered.
 *
 * A plugin's level alignment reads the WHOLE FILE and its ceiling the whole
 * selection (analysisWindow.js), and they were measured again by every plugin
 * that wanted them, after every knob move that re-solved a makeup, and by
 * every slot of a chain. On a two-hour file each of those is a read of
 * gigabytes of samples, from disk when the file is not all in memory.
 *
 * What they measure is a pure function of the audio on that stretch of the
 * timeline, and source audio never changes once stored (an edit makes new
 * segments, a render a new source). So the answer is kept under the
 * timeline's own identity over the stretch — which sources play, from where,
 * where they land — and any caller asking for the same measurement of the
 * same audio gets it back, at once, whichever plugin or revision asked first.
 * An undo back to a measured timeline costs nothing either.
 *
 *   measured('align', segments, start, end, [sampleRate, channels], () => valueOrPromise)
 *
 * A measurement still being read is shared: the second caller gets the first
 * one's promise. One that fails is forgotten.
 */
import { getSegmentDuration } from './operations.js'

/** Entries kept. Each is a number or a small object. */
const MAX_ENTRIES = 96

const entries = new Map()

/** The audio on timeline [start, end): every segment that reaches into it, exactly. */
export function regionKey(segments, start, end) {
  let key = `${start}>${end}`
  for (const seg of segments ?? []) {
    const dur = getSegmentDuration(seg)
    if (seg.outputStart + dur <= start || seg.outputStart >= end) continue
    key += `|${seg.sourceBufferId ?? ''}@${seg.sourceStart ?? 0}+${dur}>${seg.outputStart}`
  }
  return key
}

/**
 * `compute()`'s value for this audio: the remembered one, or computed now.
 * Returns what `compute` returns — a value, or a promise of one — and the
 * plain value on every later call once it has settled.
 */
export function measured(kind, segments, start, end, extra, compute) {
  const key = `${kind}|${(extra ?? []).join(',')}|${regionKey(segments, start, end)}`
  const hit = entries.get(key)
  if (hit) {
    // Most recently used last.
    entries.delete(key)
    entries.set(key, hit)
    return hit.value
  }
  const value = compute()
  const entry = { value }
  if (value && typeof value.then === 'function') {
    value.then(
      (v) => { if (entries.get(key) === entry) entry.value = v },
      () => { if (entries.get(key) === entry) entries.delete(key) },
    )
  }
  entries.set(key, entry)
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value)
  return value
}

/** Forget everything (tests). */
export function clearMeasured() {
  entries.clear()
}
