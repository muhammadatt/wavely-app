/**
 * Reading a region of a timeline whose audio may be on disk (design:
 * docs/disk-backed-audio-stage-2.md, section 4.2; step 4).
 *
 * The readers (`renderRegionToBuffer`, `readTimeline`, `regionPeakDb`, …) are
 * synchronous and THROW an EvictedBufferError when a chunk they need is out
 * of memory. Only the chunks round the playhead and the selection's edges are
 * sure to be there (audio/hotWindows.js). So a reader of anything more goes
 * through here:
 *
 *   withRegionAudio(segments, start, end, () => renderRegionToBuffer(…))
 *
 * pins every chunk the region plays, loads what is on disk, runs the
 * function, and lets go when it has finished (when its promise settles, if it
 * returns one).
 *
 * ⚠ WHEN THE AUDIO IS ALREADY IN MEMORY, WHICH IS THE USUAL CASE, IT RUNS THE
 * FUNCTION AT ONCE AND RETURNS WHAT IT RETURNS: nothing becomes asynchronous
 * for a session that fits in memory. Otherwise it returns a promise. A caller
 * in an async flow just awaits it; a synchronous caller checks for a promise
 * (`whenRegionAudio` does that for a value that is used later anyway).
 *
 * `test/ui/regionAudioGuard.test.js` lists every remaining direct call of a
 * reader outside these wrappers, each with why it is safe.
 */
import { measured } from './measureCache.js'
import { getSegmentDuration } from './operations.js'
import { renderRegionFrames, renderRegionToBuffer } from './regionRender.js'
import { chunkBuffer, chunkRuns, holdChunks, sourceInfo } from './sources.js'

/**
 * The chunks timeline [start, end) plays: source id → sorted chunk numbers.
 * @param {object} [options]
 * @param {number} [options.lead]   seconds of timeline before `start` to take in (a render's pre-roll)
 * @param {number} [options.tail]   seconds of timeline after `end`
 * @param {number} [options.beyond] seconds of each source past the range's ends (what a join's crossfade reads)
 */
export function regionChunks(segments, start, end, { lead = 0, tail = 0, beyond = 0 } = {}) {
  const from = start - lead
  const to = end + tail
  const sets = new Map()
  for (const seg of segments ?? []) {
    if (!seg.sourceBufferId) continue
    const segEnd = seg.outputStart + getSegmentDuration(seg)
    // Touching counts: a reader rounds to samples, and a join reads past an edge.
    if (segEnd < from || seg.outputStart > to) continue
    const rate = sourceInfo(seg.sourceBufferId).sampleRate
    const a = seg.sourceStart + (Math.max(from, seg.outputStart) - seg.outputStart) - beyond
    const b = seg.sourceStart + (Math.min(to, segEnd) - seg.outputStart) + beyond
    // A frame either side, for the rounding each reader does on its own.
    const runs = chunkRuns(seg.sourceBufferId, Math.floor(a * rate) - 1, Math.ceil(b * rate) + 2)
    if (!runs.length) continue
    let set = sets.get(seg.sourceBufferId)
    if (!set) sets.set(seg.sourceBufferId, set = new Set())
    for (const run of runs) set.add(run.chunk)
  }
  const out = new Map()
  for (const [id, set] of sets) out.set(id, [...set].sort((x, y) => x - y))
  return out
}

/** Whether every chunk the region plays is in memory now. */
export function regionResident(segments, start, end, options) {
  for (const [id, numbers] of regionChunks(segments, start, end, options)) {
    for (const n of numbers) if (!chunkBuffer(id, n)) return false
  }
  return true
}

/**
 * Pin the region's chunks and load those on disk. `resident` says whether
 * they were all in memory already; `ready` resolves when they are (and
 * rejects when one cannot be loaded); `release()` lets them go.
 */
export function holdRegionAudio(segments, start, end, options = {}) {
  const holds = []
  let resident = true
  for (const [id, numbers] of regionChunks(segments, start, end, options)) {
    // One hold per run of neighbouring chunks.
    for (let i = 0; i < numbers.length;) {
      let j = i
      while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++
      for (let n = numbers[i]; n <= numbers[j] && resident; n++) resident = !!chunkBuffer(id, n)
      holds.push(holdChunks(id, numbers[i], numbers[j], options.why ?? 'region'))
      i = j + 1
    }
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    for (const held of holds) held.release()
  }
  const ready = resident ? Promise.resolve() : Promise.all(holds.map(h => h.ready)).then(() => {})
  if (!resident) ready.catch(release)
  return { resident, ready, release }
}

const isThenable = value => value !== null && typeof value === 'object' && typeof value.then === 'function'

function runHeld(held, fn) {
  if (held.resident) {
    let result
    try {
      result = fn()
    } catch (err) {
      held.release()
      throw err
    }
    if (!isThenable(result)) {
      held.release()
      return result
    }
    return result.finally(held.release)
  }
  return held.ready.then(fn).finally(held.release)
}

/**
 * Run `fn` with the audio of timeline [start, end) in memory and pinned.
 * Returns what `fn` returns when the audio was there already (released when
 * that settles, if it is a promise); otherwise a promise of it.
 */
export function withRegionAudio(segments, start, end, fn, options) {
  return runHeld(holdRegionAudio(segments, start, end, options), fn)
}

/**
 * `withRegionAudio` for several spans of one timeline (`[[start, end], …]`):
 * the sampled windows of a measurement, or the two edges of a selection.
 * Only those spans are loaded, not what lies between them.
 */
export function withSpansAudio(segments, spans, fn, options) {
  const holds = []
  try {
    for (const [start, end] of spans) holds.push(holdRegionAudio(segments, start, end, options))
  } catch (err) {
    for (const h of holds) h.release()
    throw err
  }
  const release = () => { for (const h of holds) h.release() }
  const resident = holds.every(h => h.resident)
  const ready = resident ? Promise.resolve() : Promise.all(holds.map(h => h.ready)).then(() => {})
  return runHeld({ resident, ready, release }, fn)
}

/**
 * For a synchronous caller that hands the result on: `use(value)` runs at
 * once when the audio is in memory (and this returns undefined), else when it
 * has loaded and `current()` still holds — the selection, the file or the
 * settings may have moved on — and this returns a PROMISE that settles after
 * it. A caller that needs the value in place before it goes on (an apply)
 * awaits that; a preview just carries on. A failed load goes to `failed`
 * (default: logged) and the promise still resolves.
 */
export function whenRegionAudio(segments, start, end, read, use, options = {}) {
  return whenAudio(withRegionAudio(segments, start, end, read, options), use, options)
}

/** `whenRegionAudio` over several spans (see `withSpansAudio`). */
export function whenSpansAudio(segments, spans, read, use, options = {}) {
  return whenAudio(withSpansAudio(segments, spans, read, options), use, options)
}

/**
 * STEP READERS: a measurement over a whole file that must not hold the whole
 * file. It is written as a generator that YIELDS the spans it is about to
 * read (`[[start, end], …]`), reads them, and yields the next; it returns its
 * result. Run plainly (`runSteps`) the yields mean nothing and it is the
 * synchronous reader it always was, for audio that is all in memory. Run by
 * `readInSteps`, each yielded batch is loaded and pinned before the generator
 * goes on, and the batch before it is let go, so only a batch is ever held.
 * One body, so both give the same answer.
 */
let afterLongRead = () => {}

/**
 * Called each time a step reader lets a batch go. The editor runs its
 * residency pass from it, so the chunks a whole-file measurement loads leave
 * memory again as it moves on. Returns the hook it replaced.
 */
export function setAfterLongRead(fn) {
  const prev = afterLongRead
  afterLongRead = fn ?? (() => {})
  return prev
}

export function runSteps(steps) {
  for (;;) {
    const { value, done } = steps.next()
    if (done) return value
  }
}

/** Run a step reader over `segments`, loading each batch of spans as it asks. Resolves its result. */
export async function readInSteps(segments, steps, options = {}) {
  let held = []
  const release = () => { for (const h of held.splice(0)) h.release() }
  try {
    for (;;) {
      const { value, done } = steps.next()
      if (done) return value
      // The next batch is pinned before the last is let go: a chunk in both stays.
      const next = (value ?? []).map(([a, b]) => holdRegionAudio(segments, a, b, options))
      release()
      held = next
      afterLongRead()
      const waiting = held.filter(h => !h.resident)
      if (waiting.length) await Promise.all(waiting.map(h => h.ready))
    }
  } finally {
    release()
  }
}

/**
 * `whenRegionAudio` for a step reader over timeline [start, end): `use(value)`
 * at once when all of it is in memory, else when the reader has worked
 * through it a batch at a time (and `current()` still holds), returning a
 * promise that settles then. `makeSteps()` builds the generator.
 */
export function whenRegionSteps(segments, start, end, makeSteps, use, options = {}) {
  return whenAudio(withRegionSteps(segments, start, end, makeSteps, options), use, options)
}

/**
 * A step reader's value: now when [start, end) is in memory, else a promise of it.
 *
 * `options.cache` = [kind, ...what else the value depends on] remembers it
 * for this audio (measureCache.js): a later call for the same measurement of
 * the same stretch of the same sources returns the value at once.
 */
export function withRegionSteps(segments, start, end, makeSteps, options = {}) {
  if (options.cache) {
    const [kind, ...extra] = options.cache
    return measured(kind, segments, start, end, extra, () => withRegionSteps(segments, start, end, makeSteps, { ...options, cache: null }))
  }
  if (regionResident(segments, start, end)) return withRegionAudio(segments, start, end, () => runSteps(makeSteps()), options)
  return readInSteps(segments, makeSteps(), options)
}

function whenAudio(result, use, { current = () => true, failed } = {}) {
  if (!isThenable(result)) {
    use(result)
    return undefined
  }
  return result.then(
    (value) => { if (current()) use(value) },
    err => (failed ? failed(err) : console.warn('Could not load audio for a measurement:', err)),
  )
}

// Regions drawing code is waiting on, so a redraw every frame asks once.
const awaited = new Set()

/**
 * For drawing code, which must never wait: `fn()` when the region's audio is
 * in memory. When it is not, null — and the audio is asked for, and
 * `onLoaded` is called once it is in, to draw again.
 */
export function readIfLoaded(segments, start, end, fn, onLoaded = () => {}, options) {
  const held = holdRegionAudio(segments, start, end, options)
  if (held.resident) {
    try { return fn() } finally { held.release() }
  }
  const key = [...regionChunks(segments, start, end, options)].map(([id, n]) => `${id}:${n[0]}-${n[n.length - 1]}`).join('|')
  if (awaited.has(key)) {
    held.release()
    return null
  }
  awaited.add(key)
  held.ready.then(onLoaded, err => console.warn('Could not load audio to draw:', err)).finally(() => {
    held.release()
    awaited.delete(key)
  })
  return null
}

/**
 * Act on the result of something that may have had to wait for audio (an
 * edit, `withRegionAudio`): `fn(value)` now for a plain value, when it settles
 * for a promise. Returns what `fn` returns, or a promise of it.
 */
export function afterAudio(value, fn) {
  return isThenable(value) ? value.then(fn) : fn(value)
}

/** `renderRegionToBuffer` over audio that may be on disk: the channels, or a promise of them. */
export function readRegion(segments, start, end, sampleRate, channels, options) {
  return withRegionAudio(segments, start, end, () => renderRegionToBuffer(segments, start, end, sampleRate, channels), options)
}

/**
 * Frames [from, from + count) of `readRegion(segments, start, end, …)`,
 * loading and pinning only the chunks that window plays (see
 * `renderRegionFrames`): how a region too long to hold is read, a window at a
 * time. The channels, or a promise of them.
 */
export function readRegionFrames(segments, start, end, sampleRate, channels, from, count, options) {
  const a = start + from / sampleRate
  const b = Math.min(end, start + (from + count) / sampleRate)
  if (!(b > a)) return renderRegionFrames(segments, start, end, sampleRate, channels, from, count)
  return withRegionAudio(segments, a, b, () => renderRegionFrames(segments, start, end, sampleRate, channels, from, count), options)
}
