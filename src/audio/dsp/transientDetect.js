/**
 * Transient detection: where a hit starts.
 *
 * A beat slicer in the ReCycle / Slice-X sense — scan a loop, mark every hit,
 * and the slices become ranges you can export or split at. It REPLACES Cool
 * Edit Pro's "Find Beats and Mark" rather than reproducing it, and is strictly
 * more capable than what that did:
 *
 *   - Cool Edit's beat finder is a RISE detector (its settings are Decibel
 *     Rise and Rise Time). A rise in LEVEL needs the level to be low first, so
 *     it finds a kick after a gap and misses a kick under a sustained bassline.
 *   - Our level detector (dsp/phraseDetect.js) has the same blind spot for the
 *     same reason, and its own tests pin it: hits over a held tone cannot be
 *     separated at any setting.
 *
 * ⚠ SPECTRAL FLUX IS WHAT FIXES THAT, and it is the whole reason to build this
 * rather than another amplitude test. A hit is a sudden change in the SHAPE of
 * the spectrum — energy appearing across many bins at once — and that happens
 * whether or not the overall level drops beforehand. A bassline holds its own
 * bins steady; the kick on top of it adds new ones, and the flux sees it.
 *
 * The chain is the standard one (Dixon 2006; Böck et al. 2012), each step
 * earning its place:
 *
 *   1. STFT, log-compressed magnitudes.
 *   2. Flux: the half-wave-rectified rise in each bin, summed. Rectifying is
 *      what makes it an ONSET function rather than a change function — a note
 *      ending is a fall and must not read as a hit.
 *   3. An adaptive threshold from a moving median, so a loop that gets louder
 *      does not start reporting every frame.
 *   4. Peak-pick with a refractory gap, then back-track each peak to where the
 *      attack actually began.
 *
 * Pure functions on Float32Array channels — no Web Audio, so they test in Node
 * and run on the worker.
 */
import { getFFT } from './fft.js'

/** Analysis window, samples. ~21 ms at 48 kHz: long enough to resolve a kick's
 *  spectrum, short enough not to smear two fast hits together. */
export const FRAME_SIZE = 1024
/** Hop, samples. ~5.3 ms at 48 kHz — the time resolution of a detected hit. */
export const HOP_SIZE = 256

export const TRANSIENT_DEFAULTS = {
  /** 0–100. Higher finds more hits. */
  sensitivity: 50,
  /** No two hits closer than this, milliseconds. */
  minSliceMs: 60,
}

export const TRANSIENT_LIMITS = {
  sensitivity: { min: 0, max: 100 },
  minSliceMs: { min: 10, max: 2000 },
}

/**
 * Log compression of the magnitudes.
 *
 * ⚠ WITHOUT IT THE LOUDEST HIT HIDES THE REST. Flux on linear magnitudes is
 * dominated by whatever is loudest, so a loop with a loud kick and quiet hats
 * reports the kicks and nothing else — the hats' flux is real but thousandths
 * of the kick's, and no single threshold sees both. log(1 + λ|X|) squashes
 * that range. λ = 1000 is Böck's figure for signals in [-1, 1].
 */
const COMPRESS_LAMBDA = 1000

/** Half-width of the moving median window, in frames (~0.11 s at 48 kHz). */
const MEDIAN_HALF_FRAMES = 20
/** The threshold is `median * MEDIAN_FACTOR + delta`, delta set by sensitivity. */
const MEDIAN_FACTOR = 1.6
/** Sensitivity 0 → this multiple of the flux's own mean; 100 → nearly nothing. */
const DELTA_AT_MIN = 2.2
const DELTA_AT_MAX = 0.02

const clamp = (v, { min, max }) => Math.min(max, Math.max(min, v))

export function normalizeTransientSettings(settings = {}) {
  const out = { ...TRANSIENT_DEFAULTS }
  for (const key of Object.keys(TRANSIENT_DEFAULTS)) {
    const v = Number(settings[key])
    if (Number.isFinite(v)) out[key] = clamp(v, TRANSIENT_LIMITS[key])
  }
  return out
}

/** Hann window of `n` points, cached: every scan uses the same one. */
let windowCache = null
function hann(n) {
  if (windowCache?.length === n) return windowCache
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))
  windowCache = w
  return w
}

/**
 * The onset detection function: one flux reading per hop.
 *
 * Mono-summed first. ⚠ SUMMED, NOT PER-CHANNEL-MAX as the level detector does:
 * a hit arrives on both channels at once and we want its full spectral change
 * in one number, where sibilance detection wanted the loudest side's level.
 *
 * @returns {{ flux: Float64Array, hopS: number }}
 */
export function onsetEnvelope(channelData, sampleRate) {
  const length = channelData[0]?.length ?? 0
  const hopS = HOP_SIZE / sampleRate
  if (length < FRAME_SIZE) return { flux: new Float64Array(0), hopS }

  // Mono sum once, so the STFT runs over one signal rather than per channel.
  const mono = new Float64Array(length)
  for (const ch of channelData) for (let i = 0; i < length; i++) mono[i] += ch[i]
  if (channelData.length > 1) {
    for (let i = 0; i < length; i++) mono[i] /= channelData.length
  }

  const fft = getFFT(FRAME_SIZE)
  const bins = (FRAME_SIZE >>> 1) + 1
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const w = hann(FRAME_SIZE)
  const windowed = new Float64Array(FRAME_SIZE)
  const prev = new Float64Array(bins)
  const cur = new Float64Array(bins)

  const frames = 1 + Math.floor((length - FRAME_SIZE) / HOP_SIZE)
  const flux = new Float64Array(frames)

  for (let f = 0; f < frames; f++) {
    const at = f * HOP_SIZE
    for (let i = 0; i < FRAME_SIZE; i++) windowed[i] = mono[at + i] * w[i]
    fft.rfft(windowed, re, im)
    let sum = 0
    for (let k = 0; k < bins; k++) {
      const mag = Math.hypot(re[k], im[k])
      cur[k] = Math.log(1 + COMPRESS_LAMBDA * mag)
      // Half-wave rectified: only a RISE in a bin counts. A note ending is a
      // fall, and must not read as a hit.
      const rise = cur[k] - prev[k]
      if (rise > 0) sum += rise
    }
    flux[f] = sum
    prev.set(cur)
  }
  // ⚠ FRAME 0 IS MEANINGLESS AND ENORMOUS: `prev` starts at zero, so every bin
  // of the first frame reads as a rise and the flux comes out ~34x a typical
  // reading (measured 3521 against 103 on a drum loop). Left in, it is the
  // loudest "hit" in any file and drags the moving median up around it.
  if (flux.length) flux[0] = 0
  return { flux, hopS, mono }
}

/** The median of `values` over [from, to), via a copy — windows are ~40 long. */
function medianOf(values, from, to) {
  const lo = Math.max(0, from)
  const hi = Math.min(values.length, to)
  if (hi <= lo) return 0
  const slice = Array.prototype.slice.call(values, lo, hi).sort((a, b) => a - b)
  const mid = slice.length >>> 1
  return slice.length % 2 ? slice[mid] : (slice[mid - 1] + slice[mid]) / 2
}

/**
 * The frames of the onset envelope that are hits: `findTransients`' picking,
 * apart from the audio, so a region read a window at a time can use it.
 */
export function pickOnsetFrames(flux, hopS, settings = {}) {
  const s = normalizeTransientSettings(settings)
  if (!flux.length) return []

  let mean = 0
  for (const v of flux) mean += v
  mean /= flux.length
  if (!(mean > 0)) return []

  // Sensitivity runs the constant term, not the median factor: the factor is
  // what keeps the threshold above the local noise, and a user turning
  // sensitivity up should lower the bar, not disable the adaptation.
  const t = clamp(s.sensitivity, TRANSIENT_LIMITS.sensitivity) / 100
  const delta = mean * (DELTA_AT_MIN + (DELTA_AT_MAX - DELTA_AT_MIN) * t)
  const minGapFrames = Math.max(1, Math.round(s.minSliceMs / 1000 / hopS))

  const peaks = []
  for (let f = 1; f < flux.length - 1; f++) {
    const threshold = medianOf(flux, f - MEDIAN_HALF_FRAMES, f + MEDIAN_HALF_FRAMES + 1)
      * MEDIAN_FACTOR + delta
    if (flux[f] < threshold) continue
    // A local maximum, so one hit is one peak and not a run of frames.
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue
    // Refractory: keep the STRONGER of two hits inside the minimum gap, so a
    // kick is not dropped in favour of the ring that follows it.
    const last = peaks[peaks.length - 1]
    if (last !== undefined && f - last < minGapFrames) {
      if (flux[f] > flux[last]) peaks[peaks.length - 1] = f
      continue
    }
    peaks.push(f)
  }
  return peaks
}

/**
 * Where the hits are, in seconds from the start of `channelData`.
 *
 * ⚠ EACH PEAK IS BACK-TRACKED to where the attack began. The flux peaks a
 * frame or two INTO the hit — it is measuring a change, so it reads highest
 * once the hit is underway — and a slice cut there starts after the attack,
 * which is the one audible way to get a slicer wrong: every slice begins with
 * its transient clipped off. Walking back to the last frame where the flux was
 * still rising out of the noise puts the cut just before the hit instead.
 */
export function findTransients(channelData, sampleRate, settings = {}) {
  const { flux, hopS, mono } = onsetEnvelope(channelData, sampleRate)
  const peaks = pickOnsetFrames(flux, hopS, settings)
  if (!peaks.length) return []
  const located = highPassed(mono, REFINE_HIGHPASS_HZ, sampleRate)
  return peaks.map(f => refineOnset(located, sampleRate, f * HOP_SIZE))
}

/** One-pole high-pass, for the attack locator only. */
function highPassed(x, cornerHz, sampleRate) {
  const dt = 1 / sampleRate
  const rc = 1 / (2 * Math.PI * cornerHz)
  const a = rc / (rc + dt)
  const y = new Float64Array(x.length)
  let prevX = 0
  let prevY = 0
  for (let i = 0; i < x.length; i++) {
    prevY = a * (prevY + x[i] - prevX)
    prevX = x[i]
    y[i] = prevY
  }
  return y
}

/** Half-width of the attack locator's RMS window, samples (~1 ms at 48 kHz). */
const REFINE_RMS_SAMPLES = 48
/**
 * The attack locator works on audio high-passed at this corner.
 *
 * ⚠ ONLY FOR LOCATING THE ATTACK — never for detection, and never on the
 * output. A sustained bass note swings the 1 ms RMS window through a deep
 * trough every half cycle (55 Hz is an 18 ms period), and the walk-back below
 * stops at the first trough it meets, so under a loud bassline the attack was
 * placed up to a full cycle early. Measured on hits over a −12 dB 55 Hz tone,
 * worst error across the loop: 18.2 ms unfiltered, 3.8 ms at 120 Hz. The cost
 * on material with no sustained bass is about 1 ms, because an attack is
 * broadband and survives the filter.
 */
const REFINE_HIGHPASS_HZ = 120
/** The attack starts where the envelope was last this far below its peak. */
const REFINE_FLOOR = 0.1

/**
 * The sample the hit actually starts on, given the flux's peak frame.
 *
 * ⚠ THE FLUX PEAK IS EARLY, NOT LATE, AND BACK-TRACKING IT MADE THAT WORSE.
 * Measured on a hit at 0.5000 s: the flux peaks at frame 91, whose start is
 * 0.4853 — 15 ms early — because a hit only has to ENTER the 1024-sample
 * window to raise that frame's reading, so the rise appears up to a window
 * before the frame's own start time. A first version then walked back to the
 * flux's local minimum and landed at 0.4640, 36 ms early, every slice carrying
 * 36 ms of the previous hit's tail.
 *
 * So the frame only says WHERE TO LOOK: the onset is inside
 * [frameStart, frameStart + FRAME_SIZE], the span whose audio that frame saw.
 * This finds the loudest point of a short RMS envelope there and walks back to
 * where it was last `REFINE_FLOOR` of that — the foot of the attack, placed to
 * the sample and independent of the STFT's smearing.
 */
function refineOnset(signal, sampleRate, frameStart) {
  const from = Math.max(0, frameStart)
  const to = Math.min(signal.length, frameStart + FRAME_SIZE)
  return refineSegment(signal.subarray(from, to), from, sampleRate)
}

/** `refineOnset` on the frame's own samples: `segment` starts at region frame `from`. */
function refineSegment(segment, from, sampleRate) {
  const count = segment.length
  if (count < REFINE_RMS_SAMPLES * 2) return from / sampleRate

  // Short-window RMS across the search span, one reading a sample.
  const rms = new Float64Array(count)
  let sum = 0
  for (let i = 0; i < count; i++) {
    sum += segment[i] * segment[i]
    if (i >= REFINE_RMS_SAMPLES) {
      const drop = segment[i - REFINE_RMS_SAMPLES]
      sum -= drop * drop
    }
    rms[i] = sum
  }

  let peakAt = 0
  for (let i = 0; i < rms.length; i++) if (rms[i] > rms[peakAt]) peakAt = i
  const floor = rms[peakAt] * REFINE_FLOOR * REFINE_FLOOR  // comparing power
  let at = peakAt
  while (at > 0 && rms[at - 1] > floor) at--
  // The RMS reading at `at` covers the window ENDING there, so the energy
  // itself begins a window earlier.
  return Math.max(0, from + at - REFINE_RMS_SAMPLES) / sampleRate
}

/**
 * Transients as slices that TILE the span — what a slicer is for.
 *
 * Each slice runs from one hit to the next, the last to the end of the scan, so
 * every sample belongs to exactly one slice and exporting them reproduces the
 * loop. Audio before the first hit is kept as its own slice rather than
 * discarded: on a loop that starts a hair late, that leading sliver is part of
 * the bar.
 */
export function sliceSpans(transients, totalS, { minSliceMs = TRANSIENT_DEFAULTS.minSliceMs } = {}) {
  const edges = [...new Set(transients.filter(t => t > 0 && t < totalS))].sort((a, b) => a - b)
  const cuts = [0, ...edges, totalS]
  const out = []
  const minS = minSliceMs / 1000
  for (let i = 0; i < cuts.length - 1; i++) {
    const start = cuts[i]
    const end = cuts[i + 1]
    // A sliver shorter than the minimum is absorbed into the slice before it
    // rather than exported as a click.
    if (end - start < minS && out.length) out[out.length - 1].end = end
    else if (end > start) out.push({ start, end })
  }
  return out
}

/**
 * `onsetEnvelope` for audio that arrives a window at a time (a region too
 * long to hold): `push` each window's channels in order, `finish()` for
 * `{ flux, hopS, length }`, the same flux exactly. The first of the slicer's
 * two passes over such a region; `createOnsetRefiner` is the second.
 */
export function createOnsetFlux(sampleRate, channelCount) {
  const chans = Math.max(1, channelCount | 0)
  const fft = getFFT(FRAME_SIZE)
  const bins = (FRAME_SIZE >>> 1) + 1
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const w = hann(FRAME_SIZE)
  const windowed = new Float64Array(FRAME_SIZE)
  const prev = new Float64Array(bins)
  const cur = new Float64Array(bins)
  const flux = []
  let carry = new Float64Array(0)   // the mono mix from the next frame's start
  let length = 0

  function push(channelData) {
    const len = channelData?.[0]?.length ?? 0
    if (!len) return
    const mono = new Float64Array(carry.length + len)
    mono.set(carry, 0)
    for (let c = 0; c < chans; c++) {
      const ch = channelData[c] ?? channelData[channelData.length - 1]
      for (let i = 0; i < len; i++) mono[carry.length + i] += ch[i]
    }
    if (chans > 1) for (let i = carry.length; i < mono.length; i++) mono[i] /= chans
    let at = 0
    for (; at + FRAME_SIZE <= mono.length; at += HOP_SIZE) {
      for (let i = 0; i < FRAME_SIZE; i++) windowed[i] = mono[at + i] * w[i]
      fft.rfft(windowed, re, im)
      let sum = 0
      for (let k = 0; k < bins; k++) {
        const mag = Math.hypot(re[k], im[k])
        cur[k] = Math.log(1 + COMPRESS_LAMBDA * mag)
        const rise = cur[k] - prev[k]
        if (rise > 0) sum += rise
      }
      flux.push(sum)
      prev.set(cur)
    }
    carry = mono.slice(at)
    length += len
  }

  function finish() {
    const out = Float64Array.from(flux)
    if (out.length) out[0] = 0
    return { flux: out, hopS: HOP_SIZE / sampleRate, length }
  }

  return { push, finish }
}

/**
 * The second pass: each hit's frame (`pickOnsetFrames`, ascending) placed on
 * its attack, as `findTransients` places it. `push` the same region again,
 * `finish()` for the times, seconds from the region's start.
 */
export function createOnsetRefiner(sampleRate, channelCount, frames) {
  const chans = Math.max(1, channelCount | 0)
  const dt = 1 / sampleRate
  const rc = 1 / (2 * Math.PI * REFINE_HIGHPASS_HZ)
  const a = rc / (rc + dt)
  const starts = frames.map(f => f * HOP_SIZE)
  const times = []
  let prevX = 0
  let prevY = 0
  let held = new Float64Array(0)   // the high-passed mix from the next hit's frame on
  let heldAt = 0
  let length = 0
  let next = 0

  function settle(final) {
    while (next < starts.length) {
      const from = starts[next]
      const to = Math.min(length, from + FRAME_SIZE)
      if (!final && length < from + FRAME_SIZE) break
      times.push(refineSegment(held.subarray(Math.max(0, from - heldAt), Math.max(0, to - heldAt)), from, sampleRate))
      next++
    }
  }

  function push(channelData) {
    const len = channelData?.[0]?.length ?? 0
    if (!len) return
    const joined = new Float64Array(held.length + len)
    joined.set(held, 0)
    for (let i = 0; i < len; i++) {
      let x = 0
      for (let c = 0; c < chans; c++) x += (channelData[c] ?? channelData[channelData.length - 1])[i]
      if (chans > 1) x /= chans
      prevY = a * (prevY + x - prevX)
      prevX = x
      joined[held.length + i] = prevY
    }
    held = joined
    length += len
    settle(false)
    // Nothing before the next hit's frame is read again.
    const keepFrom = Math.min(length, next < starts.length ? Math.max(heldAt, starts[next]) : length)
    if (keepFrom > heldAt) {
      held = held.slice(keepFrom - heldAt)
      heldAt = keepFrom
    }
  }

  function finish() {
    settle(true)
    return times
  }

  return { push, finish }
}
