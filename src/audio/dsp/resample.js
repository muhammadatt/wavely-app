/**
 * Sample-rate conversion for Save — Kaiser-windowed sinc, any ratio.
 *
 * Why not an OfflineAudioContext at the target rate: Chromium converts an
 * AudioBufferSourceNode's rate by LINEAR INTERPOLATION, which images and
 * aliases audibly on a 48 → 44.1 kHz conversion — and that is the most common
 * one here, since a document's buffers sit at the AudioContext's rate (the
 * device's, usually 48 kHz on Windows) whatever rate the file arrived at.
 *
 * The kernel is a band-limited sinc with its cutoff at 95 % of the LOWER of the
 * two Nyquists, 32 zero crossings either side, Kaiser β 9 (stopband ≈ −90 dB).
 * It is tabulated once per call at 512 points per zero crossing and linearly
 * interpolated, so any ratio works — 44100/47999 needs no rational reduction.
 * The passband reaches 95 % of the lower Nyquist (20.9 kHz going to 44.1 kHz).
 */

const ZERO_CROSSINGS = 32
const TABLE_OVERSAMPLE = 512
const KAISER_BETA = 9
const CUTOFF = 0.95

/** Zeroth-order modified Bessel function of the first kind (series). */
function besselI0(x) {
  let sum = 1, term = 1
  const q = (x * x) / 4
  for (let k = 1; k < 64; k++) {
    term *= q / (k * k)
    sum += term
    if (term < 1e-12 * sum) break
  }
  return sum
}

/**
 * Kernel table indexed by distance in units of the cutoff's zero crossings:
 * entry i is h(i / TABLE_OVERSAMPLE), h(u) = sinc(u) · kaiser(u / ZERO_CROSSINGS).
 * One extra entry past the end so interpolation at the edge never reads past it.
 */
function buildTable() {
  const n = ZERO_CROSSINGS * TABLE_OVERSAMPLE
  const table = new Float64Array(n + 2)
  const i0b = besselI0(KAISER_BETA)
  for (let i = 0; i <= n; i++) {
    const u = i / TABLE_OVERSAMPLE
    const r = u / ZERO_CROSSINGS
    const win = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - r * r))) / i0b
    const sinc = u === 0 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u)
    table[i] = sinc * win
  }
  return table
}

let sharedTable = null

/** Output length for a conversion — exported so callers can size against it. */
export function resampledLength(inputLength, fromRate, toRate) {
  return Math.round(inputLength * toRate / fromRate)
}

/**
 * @param {Float32Array} input
 * @param {number} fromRate
 * @param {number} toRate
 * @returns {Float32Array} the input itself when the rates match
 */
export function resample(input, fromRate, toRate) {
  if (fromRate === toRate) return input
  const r = createResampler(fromRate, toRate)
  const body = r.process(input)
  const tail = r.flush()
  if (tail.length === 0) return body
  const out = new Float32Array(body.length + tail.length)
  out.set(body)
  out.set(tail, body.length)
  return out
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b]
  return a
}

/** Most phases a filter bank is built for; past it the kernel is evaluated per sample. */
const MAX_PHASES = 2048
/** Filter banks by "from:to": building one costs a few milliseconds. */
const banks = new Map()

/**
 * For a ratio of whole numbers L / M (44100 → 48000 is 160 / 147) output
 * sample j sits at input time floor(j·M / L) + phase / L with phase = j·M mod
 * L, so there are only L different sets of kernel weights. They are worked out
 * once, and each output sample is then one dot product.
 */
function filterBank(fromRate, toRate, table) {
  const key = `${fromRate}:${toRate}`
  if (banks.has(key)) return banks.get(key)
  let bank = null
  const g = Number.isInteger(fromRate) && Number.isInteger(toRate) ? gcd(fromRate, toRate) : 0
  const L = g ? toRate / g : Infinity
  if (L <= MAX_PHASES) {
    const M = fromRate / g
    const fc = CUTOFF * Math.min(1, toRate / fromRate)
    const halfWidth = ZERO_CROSSINGS / fc
    const tableStep = fc * TABLE_OVERSAMPLE
    const tableMax = ZERO_CROSSINGS * TABLE_OVERSAMPLE
    // Taps run from input index (base + lo) to (base + lo + taps − 1).
    const lo = Math.ceil(-halfWidth)
    const taps = Math.floor(1 + halfWidth) - lo + 1
    const weights = new Float64Array(L * taps)
    for (let phase = 0; phase < L; phase++) {
      const frac = phase / L
      for (let m = 0; m < taps; m++) {
        const pos = Math.abs(lo + m - frac) * tableStep
        if (pos >= tableMax) continue
        const i = pos | 0
        weights[phase * taps + m] = (table[i] + (table[i + 1] - table[i]) * (pos - i)) * fc
      }
    }
    bank = { L, M, lo, taps, weights }
  }
  banks.set(key, bank)
  return bank
}

/**
 * The conversion's arithmetic with no state of its own: any stretch of the
 * output worked out from the input it reads. `createResampler` is this fed in
 * order on one thread; a streamed import hands stretches to several threads
 * (import/resamplePool.js), and since each output sample is the same sum over
 * the same input whoever makes it, the samples are the same.
 *
 *   const k = resampleKernel(44100, 48000)
 *   k.run(x, base, j0, j1, last)   // output samples [j0, j1); x[0] is input index `base`;
 *                                  // input indices are clamped to [0, last]
 *   k.first(j) / k.end(j)          // the input indices output sample j reads: [first, end)
 *   k.finalUntil(seen, made)       // how far the output is final once `seen` input samples are in
 *   k.keepFrom(made)               // the first input index a later output still reads
 */
export function resampleKernel(fromRate, toRate) {
  if (!(fromRate > 0) || !(toRate > 0)) throw new Error('sample rates must be positive')
  const table = sharedTable ?? (sharedTable = buildTable())
  const bank = filterBank(fromRate, toRate, table)
  const ratio = toRate / fromRate
  const fc = CUTOFF * Math.min(1, ratio)
  const halfWidth = ZERO_CROSSINGS / fc
  const tableStep = fc * TABLE_OVERSAMPLE
  const tableMax = ZERO_CROSSINGS * TABLE_OVERSAMPLE
  // How far past an output sample's own input position its kernel reads.
  const reach = bank ? bank.lo + bank.taps - 1 : Math.ceil(halfWidth)
  const back = bank ? -bank.lo : Math.ceil(halfWidth)

  /** Input index output sample j is centred on (rounded down). */
  const centre = bank
    ? j => Math.floor(j * bank.M / bank.L)
    : j => Math.floor(j / ratio)

  /** Output samples j in [j0, j1), reading input indices clamped to [0, last]. */
  function run(x, base, j0, j1, last) {
    const out = new Float32Array(Math.max(0, j1 - j0))
    if (bank) {
      const { L, M, lo, taps, weights } = bank
      // Locals, and four running sums: this loop is the cost of an import.
      const shift = lo - base
      // j·M stays exact in a double far past any file length.
      for (let j = j0, n = 0; j < j1; j++, n++) {
        const jm = j * M
        const at = Math.floor(jm / L)
        const w = (jm - at * L) * taps
        const first = at + lo
        let m = first < 0 ? -first : 0
        const mEnd = first + taps - 1 > last ? last - first + 1 : taps
        const p = at + shift
        let a0 = 0
        let a1 = 0
        let a2 = 0
        let a3 = 0
        for (const stop = mEnd - 3; m < stop; m += 4) {
          a0 += x[p + m] * weights[w + m]
          a1 += x[p + m + 1] * weights[w + m + 1]
          a2 += x[p + m + 2] * weights[w + m + 2]
          a3 += x[p + m + 3] * weights[w + m + 3]
        }
        for (; m < mEnd; m++) a0 += x[p + m] * weights[w + m]
        out[n] = (a0 + a1) + (a2 + a3)
      }
    } else {
      for (let j = j0, n = 0; j < j1; j++, n++) {
        const t = j / ratio
        const kStart = Math.max(0, Math.ceil(t - halfWidth))
        const kEnd = Math.min(last, Math.floor(t + halfWidth))
        let acc = 0
        for (let k = kStart; k <= kEnd; k++) {
          const pos = Math.abs(k - t) * tableStep
          if (pos >= tableMax) continue
          const i = pos | 0
          const frac = pos - i
          acc += x[k - base] * (table[i] + (table[i + 1] - table[i]) * frac)
        }
        out[n] = acc * fc
      }
    }
    return out
  }

  return {
    ratio,
    reach,
    run,
    first: j => Math.max(0, centre(j) - back - 1),
    end: j => centre(j) + reach + 2,
    /** Output j is final once the input reaches centre(j) + reach. */
    finalUntil(seen, made) {
      let until = Math.max(made, Math.floor((seen - 1 - reach) * ratio))
      while (until > made && centre(until - 1) + reach + 1 > seen - 1) until--
      while (centre(until) + reach + 1 <= seen - 1) until++
      return until
    },
    keepFrom: made => Math.max(0, centre(made) - back - 1),
  }
}

/**
 * The conversion fed a block at a time, for audio that does not fit in memory
 * at once (a streamed import; later a streamed save). Its output, block after
 * block, is `resample()` of the whole input, sample for sample, whatever the
 * block sizes: `resample` is this, fed one block.
 *
 *   const r = createResampler(44100, 48000)
 *   out.push(r.process(block))
 *   out.push(r.flush())          // the last kernel half-width, once the input has ended
 *
 * It holds a kernel's width of input (about 64 samples going up, more going
 * down) and nothing else. One per channel.
 *
 * @returns {{ process(input: Float32Array): Float32Array, flush(): Float32Array, readonly latency: number }}
 */
export function createResampler(fromRate, toRate) {
  if (!(fromRate > 0) || !(toRate > 0)) throw new Error('sample rates must be positive')
  if (fromRate === toRate) {
    return { process: input => input, flush: () => new Float32Array(0), latency: 0 }
  }
  const kernel = resampleKernel(fromRate, toRate)

  /** Input not yet out of reach of a later output sample; `base` is the index of held[0]. */
  let held = new Float32Array(0)
  let base = 0
  /** Input samples seen so far, and output samples made. */
  let seen = 0
  let made = 0

  function run(until) {
    const out = kernel.run(held, base, made, until, seen - 1)
    made = Math.max(made, until)
    // Drop what no later output reads.
    const keepFrom = Math.max(base, Math.min(seen, kernel.keepFrom(made)))
    if (keepFrom > base) {
      held = held.slice(keepFrom - base)
      base = keepFrom
    }
    return out
  }

  return {
    /** Input samples that must follow a sample before its output is final. */
    latency: kernel.reach,
    process(input) {
      if (!input.length) return new Float32Array(0)
      const joined = new Float32Array(held.length + input.length)
      joined.set(held)
      joined.set(input, held.length)
      held = joined
      seen += input.length
      return run(kernel.finalUntil(seen, made))
    },
    flush() {
      const out = run(resampledLength(seen, fromRate, toRate))
      held = new Float32Array(0)
      return out
    },
  }
}
