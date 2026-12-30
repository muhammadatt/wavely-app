/**
 * VoxPressor's per-file measurements: the readouts under the knobs and each
 * stage's makeup. See docs/voxpressor_spec.md §4.2 and §5.
 *
 * The knobs are the compressors' own — Peaks is the 1176's Input, Body the
 * LA-2A's Peak Reduction — each offset by the file's gated-RMS alignment, so a
 * position means the same at any recording level and the compression answers
 * a knob move at once. Nothing here moves a knob. What it measures, from one
 * render per stage:
 *
 * - PEAKS (readout) — how far the 1176 took the loudest peaks down: the
 *   median, over the loudest blocks, of each block's input peak minus its
 *   output peak; and what it cost the voice (`peaksBodyDb`, the median level
 *   drop on the voiced blocks), which the panel warns about past
 *   `PEAKS_BODY_WARN_DB`.
 * - BODY (readout) — the LA-2A's average gain reduction over the voiced blocks
 *   of what the Peaks stage left.
 * - MAKEUP — PER STAGE, as the owner's hand-built 1176 → LA-2A chain does
 *   it: each stage makes up its own level with the compressors' shared
 *   99.9th-percentile reference, runs into a lookahead LIMITER at the
 *   source's peak, and has its peak restored to that ceiling. Always on, no
 *   switch (owner's call). The 1176's in closed form (`percentileMakeupDb`),
 *   the LA-2A's by `solveMakeupPlan`.
 *
 * ⚠ A LIMITER, NOT THE COMPRESSORS' SOFT CEILING. The percentile makeup lifts
 * a few onsets 3–4 dB over the ceiling (0.15 % of "Messy and Bright"'s samples
 * at Body 4). The plugins' own `softCeiling` bends them with a tanh, which
 * distorts on loud transients (owner's verdict: the harmonics this chain is
 * tuned for are the LA-2A's, not the ceiling's). The limiter takes them down
 * with a gain.
 *
 * ⚠ ONE KERNEL RENDER PER STAGE, AND THE LIMITERS OFFLINE (`limitChannels`).
 * The first build re-rendered the kernel for every makeup step and every
 * restore: 3.2 s on 30 s of narration against LA Vintage 2A's 0.75 s, felt as
 * the makeup and readouts lagging both standalone plugins.
 *
 * ⚠ THE KNOBS WERE TARGETS FIRST, SOLVED BY A SECANT SEARCH over each stage's
 * detector offset ("Peaks 3" = 3 dB off the peaks on every voice). Replaced
 * by direct knobs (owner's call): beyond the gated-RMS alignment the search
 * moved the offset only 1.1–1.2 dB (Peaks) and 0.3–0.4 dB (Body) between two
 * real clips 3.3 dB apart in crest, while it cost a 4–7 s wait on every knob
 * move during which the old setting kept playing.
 *
 * ⚠ WHY PER STAGE. One peak restore after both compressors (the previous
 * build) could not match the chain: the LA-2A's slow opto lowers the sustained
 * voice more than each syllable's onset, so the crest grows and a single
 * restore hands back only what the peak-to-body gap shrank — +1.0 dB at Peaks
 * 3 / Body 4 on the owner's "Messy and Bright" clip, where the chain made
 * +3.3. Per stage it is +3.5, almost all from the 1176 stage, as the owner
 * described the chain. The extra level is each stage's limiter taking down
 * the few onsets the percentile-referenced makeup lifts over the source peak.
 *
 * ⚠ HISTORY. Level-matched makeup (gated RMS back on the input's) was stage
 * 1's and was rejected for never making anything louder. A single true-peak
 * restore came next and lost to the per-stage chain above; it was also pinned
 * by any one peak the 1176 could not see — a bright "s" on "Messy and Bright"
 * left the whole clip 3.6 dB quieter until the 1176's detector was made to
 * hear sibilance (`peaksTap`).

 * ⚠ SEQUENTIAL, AND EACH STAGE IS MEASURED ON WHAT IT HEARS. Peaks on the
 * input; Body on the Peaks output (rendered once with its makeup and then fed
 * to a kernel with Peaks bypassed, which at the base rate is a zero-length
 * delay, so it is the chain exactly); each stage's makeup on its own output.
 *
 * ⚠ ALL RENDERS ARE BASE RATE (`oversample: false`), as every compressor's
 * makeup solve is: the detector and the ballistics run at the base rate in
 * both modes, so the gain trajectory is the same; only the inter-sample detail
 * of the audio differs, which a block peak or a percentile barely sees.
 */
import {
  processVoxPressorBuffer, VoxPressorKernel, parallelFetParams, PARALLEL_INPUT_KNOB,
  parallelLa2aParams, parallelCompOf, parallelDeEssDepthDb, parallelSibEmphOf,
} from './voxPressorProcessor.js'
import { LA2AKernel } from './la2aProcessor.js'
import { measureVoiceProfile } from './voiceProfile.js'
import { gatedRmsOfChannels } from './dsp/inputAlign.js'
import {
  peakOfChannels, solveMakeupPlan, percentileOfChannels, MAKEUP_PERCENTILE, percentileBlendGain, blendInto,
  ceilingKneeDbFor, softCeiling, float32AtOrBelow,
} from './dsp/makeupReference.js'
import { limitChannels } from './dsp/peakLimiter.js'
import { processDeEsserBuffer, levelOffsetDbFor } from './deEsserProcessor.js'
import { FET1176Kernel, inputDriveDbForKnob } from './fet1176Processor.js'
import { ParallelDetector } from './dsp/voiceDetector.js'
import { ParallelDeEsser } from './dsp/parallelDeEsser.js'
import { alignDbForRms } from './dsp/inputAlign.js'

/** Block length for the peak and voiced-level statistics, seconds. */
export const SOLVE_BLOCK_S = 0.1
/** Share of blocks, by input peak, that count as "the loudest peaks". */
export const LOUDEST_SHARE = 0.1
const LOUDEST_MIN = 5
const LOUDEST_MAX = 60
/** Voiced = block RMS within this many dB of the gated level. Reasoned. */
export const VOICED_GATE_DB = 10
/**
 * How much the Peaks stage may lower the voice itself (median level drop on
 * the voiced blocks, dB) before the panel warns. A WARNING, NOT A CAP.
 *
 * ⚠ IT REPLACED A FIXED FLOOR THAT CAPPED THE KNOB. The first build kept the
 * 1176's knee ≥ 8 dB over the detector's gated level, a reasoned proxy for
 * "stay off the voice". On a real narration clip (−1 dBFS peak, −20.9 dBFS
 * gated) it stopped Peaks at 2.57 dB for every setting from 3 to 10 — while
 * the voice it was protecting measured 0.01 dB touched. Measured past it, the
 * same clip took 5.0 dB off its peaks for 0.24 dB of voice, 5.9 for 0.55, 6.7
 * for 0.97. The proxy was wrong by several dB, and a knob that silently stops
 * responding is worse than one that says what it is costing. Owner's call:
 * warn, don't cap. 0.5 is reasoned.
 */
export const PEAKS_BODY_WARN_DB = 0.5
/**
 * Where the voice counts as TOUCHED at all, dB — the guide's amber edge (owner,
 * November 2026: "we typically want to avoid any gain reduction to the body at
 * all"; amber from the first touch, red past `PEAKS_BODY_WARN_DB`). 0.05 is
 * where the readout, printed to 0.1 dB, stops reading 0.0 — so the ring turns
 * amber exactly when the line first shows the voice touched.
 */
export const PEAKS_BODY_TOUCH_DB = 0.05
function db(v) {
  return v > 0 ? 20 * Math.log10(v) : -Infinity
}

function blockStats(channels, sampleRate) {
  const n = channels[0].length
  const W = Math.max(1, Math.round(SOLVE_BLOCK_S * sampleRate))
  const nb = Math.floor(n / W)
  const peak = new Float64Array(nb)
  const rms = new Float64Array(nb)
  for (let b = 0; b < nb; b++) {
    let p = 0
    let e = 0
    for (const ch of channels) {
      for (let i = b * W; i < (b + 1) * W; i++) {
        const v = ch[i]
        const a = v < 0 ? -v : v
        if (a > p) p = a
        e += v * v
      }
    }
    peak[b] = p
    rms[b] = Math.sqrt(e / (W * channels.length))
  }
  return { peak, rms, W }
}

function median(values) {
  if (values.length === 0) return 0
  const s = Float64Array.from(values).sort()
  const m = s.length >> 1
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m])
}

/**
 * What a render did to the loudest peaks and to the body, against its input.
 * Both arrays must be latency-free against each other (base-rate renders are).
 */
export function peaksAndBodyDb(input, output, sampleRate, loudestIdx, voicedIdx) {
  const a = blockStats(input, sampleRate)
  const b = blockStats(output, sampleRate)
  const peaksDb = median(loudestIdx.map(k => db(a.peak[k]) - db(b.peak[k])))
  const bodyDb = median(voicedIdx.map(k => db(a.rms[k]) - db(b.rms[k])))
  return { peaksDb, bodyDb }
}

/** The loudest blocks by peak, and the voiced blocks by level, of the input. */
export function referenceBlocks(channels, sampleRate) {
  const { peak, rms } = blockStats(channels, sampleRate)
  const nb = peak.length
  const order = Array.from({ length: nb }, (_, k) => k).sort((x, y) => peak[y] - peak[x])
  const count = Math.max(LOUDEST_MIN, Math.min(LOUDEST_MAX, Math.round(nb * LOUDEST_SHARE)))
  const loudestIdx = order.slice(0, Math.min(nb, count)).filter(k => peak[k] > 0)
  const gatedDb = db(gatedRmsOfChannels(channels, sampleRate))
  const voicedIdx = []
  for (let k = 0; k < nb; k++) if (db(rms[k]) > gatedDb - VOICED_GATE_DB) voicedIdx.push(k)
  return { loudestIdx, voicedIdx, gatedDb }
}

/**
 * THE PEAKS GUIDE — where the Peaks knob does its job on THIS file.
 *
 * The 1176 stage is there to bring the loudest peaks down to the voice, not
 * to compress the voice: past that it reads as obviously compressed and takes
 * the work the gentler stages after it should share. Its makeup makes every
 * extra dB of it LOUDER, so "more" sounds "better" to a naive ear — the guide
 * puts the job's size on the knob instead.
 *
 * - GAP (`peaksGapDb`): how far the loudest peaks stand over a typical
 *   syllable's — the median peak of the loudest 100 ms blocks (the readout's
 *   own `referenceBlocks`) minus the median PEAK of the voiced blocks. Peak
 *   against peak: against the voice's RMS it would count every syllable's own
 *   crest as excess.
 * - TARGET: the drive at which the stage takes the gap off the loudest peaks.
 * - TOUCH: the drive at which it first lowers the voice itself
 *   (`PEAKS_BODY_TOUCH_DB` of "voice touched") — the ring's amber edge.
 * - WARN: the drive at which it lowers the voice `PEAKS_BODY_WARN_DB` — red.
 *   (TARGET is no longer drawn on the ring; AUTO, off the panel, still uses it.)
 *
 * Measured on four clips (30 s windows, November 2026) the two edges agree to
 * about one knob step: Messy and Bright gap 3.8 dB → Peaks ≈ 3.7 (warn 4),
 * David Greenberg 5.5 → 4.9 (5), Actual Grownup 5.7 → 5.0 (4.1), Fix slide
 * four 2.1 → 2.3 (3.2). The gap varies 2–6 dB between voices, so no single
 * knob position is right for all of them.
 *
 * ⚠ A GUIDE, NEVER A CAP (the 8 dB floor that once capped this knob was wrong
 * by several dB on a real clip). ⚠ On a few seconds the loudest set is 5
 * blocks and the gap is noisy.
 *
 * Both drives are in dB RELATIVE TO THE FILE'S ALIGNMENT (the knob's own
 * `peaksDriveDb`, which lives with the panel params), solved inside
 * `rangeDb`; null = not reached even at the top of the range. Searched by
 * bracketed secant on Peaks-stage renders (base rate, ~0.3 s per 30 s), at
 * most `PEAKS_GUIDE_MAX_RENDERS`, sharing every render between both edges, and
 * cached on the region and the 1176's settings — so it costs once per region,
 * not per knob move.
 */
export const PEAKS_GUIDE_MAX_RENDERS = 10
const PEAKS_GUIDE_TOL_DB = 0.1
const PEAKS_GUIDE_WARN_TOL_DB = 0.05
const PEAKS_GUIDE_TOUCH_TOL_DB = 0.02

/** How far the loudest blocks' peaks stand over the voiced blocks' peaks, dB (≥ 0), or null. */
export function peaksGapDb(channels, sampleRate) {
  const { peak } = blockStats(channels, sampleRate)
  const ref = referenceBlocks(channels, sampleRate)
  if (ref.loudestIdx.length === 0 || ref.voicedIdx.length === 0) return null
  const loud = median(ref.loudestIdx.map(k => db(peak[k])))
  const voice = median(ref.voicedIdx.filter(k => peak[k] > 0).map(k => db(peak[k])))
  return Number.isFinite(loud - voice) ? Math.max(0, loud - voice) : null
}

/**
 * The drive in [lo, hi] at which `f` (increasing in drive) reaches `goal`,
 * from the points `at` has rendered and as few more as it takes. Returns lo
 * when even lo is past it, null when hi falls short.
 *
 * `log: true` interpolates and extrapolates on ln f rather than f — for a
 * figure that grows roughly EXPONENTIALLY with drive, as the voice-touched
 * one does where the 1176 first reaches the voice (0.0002 → 0.0015 → 0.028
 * → 0.58 dB at drive 0.6 / 1.3 / 2.6 / 5.3 on a real clip). A straight line
 * through such points overshoots or crawls; on ln f it lands. The tolerance
 * stays on f itself. Values at or under `LOG_FLOOR_DB` carry no slope.
 */
const LOG_FLOOR_DB = 1e-5
/** The first step up when nothing says how steep `f` is yet (log mode), dB. */
const LOG_FIRST_STEP_DB = 1
export function findDrive(at, points, f, goal, tol, lo, hi, budget, { log = false } = {}) {
  const T = log ? (x => Math.log(Math.max(x, LOG_FLOOR_DB))) : (x => x)
  const tGoal = T(goal)
  for (;;) {
    let a = null
    let b = null
    let best = null
    for (const q of points) {
      const fq = f(q)
      const e = fq - goal
      const v = T(fq) - tGoal
      if (!best || Math.abs(e) < Math.abs(best.e)) best = { d: q.driveDb, e }
      if (e < 0 && (!a || q.driveDb > a.d)) a = { d: q.driveDb, v }
      if (e >= 0 && (!b || q.driveDb < b.d)) b = { d: q.driveDb, v }
    }
    if (best && Math.abs(best.e) <= tol) return best.d
    if (b && b.d <= lo + 1e-9) return lo
    if (a && a.d >= hi - 1e-9) return null
    let d
    if (a && b) {
      // Regula falsi, kept strictly inside the bracket.
      d = a.d + (b.d - a.d) * (-a.v) / (b.v - a.v)
      const m = 0.1 * (b.d - a.d)
      d = Math.min(b.d - m, Math.max(a.d + m, d))
      if (b.d - a.d < 0.05) return d
    } else if (a) {
      // All short: step up along the slope of the two highest points (at
      // least 0.3 dB per dB on a linear f, so a flat stretch still moves), or
      // to the top — and at least DOUBLE the last spacing. ⚠ Without the
      // doubling a goal that starts flat (the voice-touched figure grows
      // ~0.003 dB per dB at the bottom of a quiet voice's travel) crawled
      // 0.17 dB a render, spent the whole budget a quarter of the way up and
      // read "not reached", so the ring painted all green.
      const up = points.filter(q => q.driveDb <= a.d).sort((x, y) => y.driveDb - x.driveDb)
      const spacing = up.length > 1 ? up[0].driveDb - up[1].driveDb : 0
      let step
      if (log) {
        // On ln f the slope is a usable estimate, so it is trusted as it is
        // (doubling past it cost three renders on the red edge); the doubling
        // only moves a search that has no slope yet.
        const known = up.length > 1 && f(up[0]) > LOG_FLOOR_DB && f(up[1]) > LOG_FLOOR_DB
        const slope = known ? (T(f(up[0])) - T(f(up[1]))) / spacing : 0
        step = slope > 0 ? (-a.v) / slope : Math.max(LOG_FIRST_STEP_DB, 2 * spacing)
      } else {
        // The doubling grows a step the slope FLOOR has shrunk, up to the
        // secant's own estimate and never past it: a plain "at least double"
        // overrode a good secant (Body guide, PR 60 → 64 at 0.25 dB per PR,
        // asked for 68; doubling sent it to 72 and cost a render back).
        const slope = up.length > 1 ? (f(up[0]) - f(up[1])) / spacing : 0
        const secant = slope > 0 ? (-a.v) / slope : Infinity
        step = Math.max((-a.v) / Math.max(0.3, slope), Math.min(2 * spacing, secant))
      }
      d = Math.min(hi, a.d + step)
    } else if (b) {
      // All past the goal: step DOWN along the slope of the two lowest points,
      // or halfway to the bottom with one. It went straight to `lo`, a render
      // far from the answer whenever the seed sat above the goal (the Body
      // guide after a Peaks move rendered PR 38 to find an edge near 59).
      const dn = points.filter(q => q.driveDb >= b.d).sort((x, y) => x.driveDb - y.driveDb)
      const sp = dn.length > 1 ? dn[1].driveDb - dn[0].driveDb : 0
      const slope = sp > 0 ? (T(f(dn[1])) - T(f(dn[0]))) / sp : 0
      d = slope > 0 ? Math.max(lo, b.d - b.v / slope) : 0.5 * (lo + b.d)
    } else {
      d = 0.5 * (lo + hi)
    }
    if (budget() <= 0) {
      if (a && b) return a.d + (b.d - a.d) * (-a.v) / (b.v - a.v)
      return a ? null : lo
    }
    at(d)
  }
}

/** See the PEAKS GUIDE note above. `seed` is a render the upstream measurement already made. */
function solvePeaksGuide(channels, sampleRate, base, alignDb, rangeDb, seed) {
  const gapDb = peaksGapDb(channels, sampleRate)
  const [lo, hi] = rangeDb
  if (gapDb === null || !(hi > lo)) return { gapDb, targetDriveDb: null, touchDriveDb: null, warnDriveDb: null, renders: 0 }
  const ref = referenceBlocks(channels, sampleRate)
  const points = []
  let renders = 0
  const at = d => {
    renders++
    const raw = renderPeaks(channels, sampleRate, base, { peaksAlignDb: alignDb + d })
    const r = peaksAndBodyDb(channels, raw, sampleRate, ref.loudestIdx, ref.voicedIdx)
    points.push({ driveDb: d, peaksDb: r.peaksDb, bodyDb: r.bodyDb })
  }
  if (seed && seed.driveDb >= lo && seed.driveDb <= hi) points.push(seed)
  const budget = () => PEAKS_GUIDE_MAX_RENDERS - renders
  // The readout moves ~0.9 dB per dB of drive once the stage catches: a
  // first guess from the seed lands most searches in two or three renders.
  if (points.length === 0) at(Math.min(hi, Math.max(lo, 0)))
  // The ring's two edges first (they get the render budget), the target last.
  // The voice-touched figure grows ~exponentially with drive: searched on its log.
  const touchDriveDb = findDrive(at, points, q => q.bodyDb, PEAKS_BODY_TOUCH_DB, PEAKS_GUIDE_TOUCH_TOL_DB, lo, hi, budget, { log: true })
  const warnDriveDb = findDrive(at, points, q => q.bodyDb, PEAKS_BODY_WARN_DB, PEAKS_GUIDE_WARN_TOL_DB, lo, hi, budget, { log: true })
  const targetDriveDb = gapDb <= 0 ? lo
    : findDrive(at, points, q => q.peaksDb, gapDb, PEAKS_GUIDE_TOL_DB, lo, hi, budget)
  return { gapDb, targetDriveDb, touchDriveDb, warnDriveDb, renders }
}

/**
 * THE BODY GUIDE (November 2026): the Body knob's ring, green / amber / red by
 * how hard the LA-2A levels THIS voice — its average cell reduction on the
 * voiced blocks, the number under the knob. Amber past `BODY_GUIDE_EDGE_DB`,
 * red past `BODY_GUIDE_WARN_DB`.
 *
 * ⚠ Both REASONED, not auditioned: ~3–6 dB is the usual LA-2A leveling on a
 * voice, and this figure is an average over the voiced blocks, so the peaks
 * take more. 4 keeps the shipping Body (PR 57) green on the owner's two clips
 * (3.8 / 3.4 dB, spec §calibration), PR 60 turns amber (4.7 / 4.3) and PR 70
 * red (7.5 / 7.1).
 *
 * Searched in Peak Reduction over the knob's span on meter-only LA-2A renders
 * of the Peaks output (its reduction does not depend on its makeup), at most
 * `BODY_GUIDE_MAX_RENDERS`, seeded by the readout's own render. It reads the
 * Peaks output, so a Peaks move re-solves it; the Body knob never does.
 */
export const BODY_GUIDE_EDGE_DB = 4
export const BODY_GUIDE_WARN_DB = 6
export const BODY_GUIDE_MAX_RENDERS = 6
const BODY_GUIDE_TOL_DB = 0.1

/** Average cell reduction (dB) over the voiced blocks, from a Body render's meter. */
function bodyAvgGrDb(rr, voicedIdx, sampleRate) {
  const per = Math.round(SOLVE_BLOCK_S * sampleRate) / 128
  let sum = 0
  let count = 0
  for (const k of voicedIdx) {
    const from = Math.floor(k * per)
    const to = Math.min(rr.bodyGr.length, Math.floor((k + 1) * per))
    for (let j = from; j < to; j++) { sum += rr.bodyGr[j]; count++ }
  }
  return count > 0 ? sum / count : 0
}

/** See the BODY GUIDE note above. `prRange` is [PR at knob 0, PR at the top]; null edges = not reached. */
function solveBodyGuide(sampleRate, up, prRange) {
  const { afterPeaks, bodyAlignDb, peaksBase } = up
  const [lo, hi] = prRange
  if (!afterPeaks || !Number.isFinite(bodyAlignDb) || !(hi > lo)) return { edgePr: null, warnPr: null, renders: 0 }
  const ref = referenceBlocks(afterPeaks, sampleRate)
  if (ref.voicedIdx.length === 0) return { edgePr: null, warnPr: null, renders: 0 }
  const points = []
  let renders = 0
  const at = pr => {
    renders++
    const rr = renderBody(afterPeaks, sampleRate, peaksBase, bodyAlignDb, { bodyPeakReduction: pr, bodyMakeupDb: 0 }, { meter: true })
    points.push({ driveDb: pr, grDb: bodyAvgGrDb(rr, ref.voicedIdx, sampleRate) })
  }
  if (up.bodySample && up.bodySample.driveDb >= lo && up.bodySample.driveDb <= hi) points.push(up.bodySample)
  else at(0.5 * (lo + hi))
  const budget = () => BODY_GUIDE_MAX_RENDERS - renders
  const edgePr = findDrive(at, points, q => q.grDb, BODY_GUIDE_EDGE_DB, BODY_GUIDE_TOL_DB, lo, hi, budget)
  const warnPr = findDrive(at, points, q => q.grDb, BODY_GUIDE_WARN_DB, BODY_GUIDE_TOL_DB, lo, hi, budget)
  return { edgePr, warnPr, renders }
}

/**
 * Measure VoxPressor for one region at the current knobs: the readouts and
 * every stage's makeup, ceiling and restore.
 *
 * @param {Float32Array[]} channels   the region (or its analysis window)
 * @param {number} sampleRate
 * @param {object} p                  KERNEL params (`toKernelParams`): the
 *   knobs, `peaksOn` / `bodyOn`, both alignments and the bench
 * @param {number|null} [p.cornerHz]  the voice's rumble corner, if already
 *   measured (null = unmeasurable; absent = measure it here)
 */
export function measureVoxPressor(channels, sampleRate, p = {}) {
  /**
   * ⚠ EVERYTHING BEFORE PARALLEL IS CACHED, keyed on the region's samples and
   * the params those stages read (`upstreamKey`), so a Parallel move — Mix, its
   * compressor, its de-esser — re-solves only the Parallel stage. 30 s of
   * "Messy and Bright": LA-2A 2.8 s cold → 0.8–1.1 s (its makeup still
   * iterates renders), 1176 2.0 s → 0.4–0.6 s. One entry: a single panel
   * measures one region at a time; the answer is identical to a cold one.
   */
  const C = cachesFor(p.owner)
  const hash = channelsHash(channels)
  p = withVoiceProfile(channels, sampleRate, p, hash, C)
  const key = upstreamKey(channels, sampleRate, p, hash)
  /**
   * `measureUntil: 'body'` — the panel's FIRST PASS after a Peaks / Body /
   * Speed move: Peaks and Body only (~0.9 s of the ~2.5 s on 30 s of
   * narration), so their makeups and readouts land before De-ess and Parallel
   * are re-solved; the full pass that follows reuses them (the `body` cache). The
   * result carries `partial: true` and no De-ess / Parallel values.
   */
  const untilBody = p.measureUntil === 'body'
  let up = C.upstream?.key === key ? C.upstream.value : null
  if (!up && untilBody) {
    const bKey = bodyKey(channels, sampleRate, p, hash)
    up = C.body?.key === bKey ? C.body.value : null
    if (!up) {
      up = measureThroughBody(channels, sampleRate, p)
      C.body = { key: bKey, value: up }
    }
  }
  if (!up) {
    up = measureUpstream(channels, sampleRate, p, hash, C)
    C.upstream = { key, value: up }
  }
  const out = { ...up.out }
  if (up.silent) return out
  if (untilBody) {
    out.partial = true
    return out
  }
  const { afterDeEss, voiceF0Hz, ceilingDb } = up

  // ── PARALLEL ── the parallel 1176's alignment and wet makeup, measured on
  // the de-esser's output (spec §4.4: measure it on what it hears). The makeup
  // is solved ON THE BLEND at the current Mix (the LA-2A mix law), so the Mix
  // knob re-measures; one oversampled render of the wet path answers it.
  // ⚠ Not `computeFET1176AutoMakeupPlan`: that renders without the sidechain,
  // and this 1176 listens through `ParallelDetector`.
  const pKey = p.parallelMix > 0 ? parallelKey(key, p) : null
  if (pKey && C.parallel?.key === pKey) {
    Object.assign(out, C.parallel.value)
  } else if (p.parallelMix > 0) {
    // The LA-2A aligns on the SOURCE (the file's `alignDb`, which reaches the
    // kernel as `bodyAlignDb`), as an LA Vintage 2A slot's preview does — see
    // `PARALLEL_COMPS`. The 1176 aligns on what it hears.
    out.parallelAlignDb = parallelCompOf(p) === 'la2a' && Number.isFinite(p.bodyAlignDb)
      ? p.bodyAlignDb
      : alignDbForRms(gatedRmsOfChannels(afterDeEss, sampleRate))
    const at = { ...p, voiceF0Hz, parallelAlignDb: out.parallelAlignDb }
    const solved = parallelCompOf(p) === 'la2a'
      ? parallelLa2aSolve(afterDeEss, sampleRate, at)
      : parallelFetSolve(afterDeEss, sampleRate, at)
    out.parallelMakeupDb = solved.makeupDb
    /**
     * ⚠ THE PEAK IS HELD BY THE COMPRESSOR'S OWN SIZED SOFT CEILING, NOT A
     * LIMITER — each option exactly as its standalone plugin holds it (owner,
     * October 2026, "keep the two versions consistent"): the ceiling at the
     * source peak, its knee sized by the solve (`ceilingKneeDbFor`) from how far
     * the un-ceilinged blend overshoots. The LA-2A's blend overshot by ~3 dB on
     * "Messy and Bright"; the knee bent 0.06 % of its samples by more than
     * 0.1 dB, where the lookahead limiter it replaced dipped 5.1 % — it turned
     * whole onsets down for its 50 ms release, which the owner heard as less
     * warm and full than an LA Vintage 2A slot (renders −32.5 dB apart; the
     * compressors themselves null to −∞).
     *
     * The 1176 also keeps LA Classic 76's PEAK RESTORE (its apply's
     * `restorePeakToCeiling`): the sibilance emphasis lets the copy catch the
     * "s" peaks that set the region's peak, which left the blend 0.3–0.6 dB
     * under the source peak. The LA-2A has none, as LA Vintage 2A has none.
     * Measured on the window, as Body's; past it the limiter after the stage,
     * a backstop that is otherwise idle, holds the peak.
     */
    if (solved.blend) {
      const overDb = db(peakOfChannels(solved.blend)) - ceilingDb
      out.parallelCeilingKneeDb = ceilingKneeDbFor(overDb)
      if (parallelCompOf(p) !== 'la2a') {
        const lin = float32AtOrBelow(Math.exp(ceilingDb * (Math.LN10 / 20)))
        const knee = lin * Math.exp(-out.parallelCeilingKneeDb * (Math.LN10 / 20))
        let pk = 0
        for (const c of solved.blend) for (const v of c) { const a = Math.abs(softCeiling(v, lin, knee)); if (a > pk) pk = a }
        out.parallelRestoreDb = restoreToCeilingDb(ceilingDb, db(pk))
      }
    }
    C.parallel = {
      key: pKey,
      value: Object.fromEntries(PARALLEL_OUT.filter(k => k in out).map(k => [k, out[k]])),
    }
  }
  return out
}

/** What the Parallel stage measures, and so what its cache hands back. */
const PARALLEL_OUT = ['parallelAlignDb', 'parallelMakeupDb', 'parallelCeilingKneeDb', 'parallelRestoreDb']

/**
 * THE PARALLEL SOLVE IS CACHED (November 2026): it was ~55 % of a measurement
 * and re-ran on every one — a Lo Detail or Output level move, or a re-measure
 * with nothing changed, cost ~1 s for an answer that could not have moved.
 * Keyed on the upstream key (the window and everything Peaks → Body → De-ess
 * read, so the de-esser's output it measures on is pinned, as is `peaksSpeed`,
 * which the 1176 copy's timing follows) plus every Parallel SETTING. The
 * stage's own measured values, the bypass derived from them and the warm-start
 * guess are left out: they are fed back on the next call, and keying on them
 * would miss every time.
 */
// `parallelOn` too: the kernel's bypass, which flips on when these values first
// land — derived from them, read by no solve.
const PARALLEL_NOT_KEY = new Set([...PARALLEL_OUT, 'parallelMakeupGuess', 'parallelOn'])
function parallelKey(upKey, p) {
  const params = {}
  for (const k of Object.keys(p).sort()) if (k.startsWith('parallel') && !PARALLEL_NOT_KEY.has(k)) params[k] = p[k]
  return `${upKey}|${JSON.stringify(params)}`
}

/**
 * THE KNOBS' GUIDES — the Peaks ring (`solvePeaksGuide`) when
 * `p.peaksGuideRangeDb` is set, the Body ring (`solveBodyGuide`) when
 * `p.bodyGuidePrRange` is. Panel only, never an apply's (AUTO would move the
 * knob mid-apply).
 *
 * ⚠ ITS OWN CALL, AFTER `measureVoxPressor` (November 2026): solved inside the
 * measurement they held the readouts and makeups back ~2.2 s on every new
 * region (the Body guide's LA-2A renders ~1.8 s of it, the Peaks guide's ~0.4)
 * — and the Body guide again on every Peaks move — for rings that can colour
 * in a moment later. Asked right after a
 * measurement with the same params, the Peaks → Body half it needs comes from
 * that measurement's cache; a cold call measures it.
 *
 * Each guide is cached on what it depends on, so a knob move costs nothing:
 * the Peaks guide on the region and the 1176's settings (not its knob), the
 * Body guide on everything Body hears except its own knob.
 *
 * @returns {{ peaksGuide?: object, bodyGuide?: object }}
 */
export function measureVoxPressorGuides(channels, sampleRate, p = {}) {
  const res = {}
  const wantPeaks = Array.isArray(p.peaksGuideRangeDb) && Number.isFinite(p.bodyAlignDb)
  const wantBody = Array.isArray(p.bodyGuidePrRange) && Number.isFinite(p.bodyAlignDb)
  if (!wantPeaks && !wantBody) return res
  const C = cachesFor(p.owner)
  const hash = channelsHash(channels)
  p = withVoiceProfile(channels, sampleRate, p, hash, C)
  const key = upstreamKey(channels, sampleRate, p, hash)
  let up = C.upstream?.key === key ? C.upstream.value : null
  if (!up) {
    const bKey = bodyKey(channels, sampleRate, p, hash)
    up = C.body?.key === bKey ? C.body.value : null
  }
  if (!up) {
    // No measurement to borrow from: the guides run on workers of their own,
    // beside the measurement (processing.js), so they render the Peaks stage
    // themselves — and nothing after it, which neither search reads.
    const lKey = upstreamKey(channels, sampleRate, p, hash, BODY_GUIDE_SKIP)
    up = C.lean?.key === lKey ? C.lean.value : null
    if (!up) {
      up = measureThroughBody(channels, sampleRate, p, { until: 'peaks' })
      C.lean = { key: lKey, value: up }
    }
  }
  if (up.silent) return res
  if (wantPeaks) {
    const gKey = guideKey(channels, sampleRate, p, up, hash)
    let guide = C.guide?.key === gKey ? C.guide.value : null
    if (!guide) {
      guide = solvePeaksGuide(channels, sampleRate, up.peaksBase, p.bodyAlignDb, p.peaksGuideRangeDb, up.peaksSample)
      C.guide = { key: gKey, value: guide }
    }
    res.peaksGuide = guide
  }
  if (wantBody) {
    const bgKey = bodyGuideKey(channels, sampleRate, p, up, hash)
    let bg = C.bodyGuide?.key === bgKey ? C.bodyGuide.value : null
    if (!bg) {
      bg = solveBodyGuide(sampleRate, up, p.bodyGuidePrRange)
      C.bodyGuide = { key: bgKey, value: bg }
    }
    res.bodyGuide = bg
  }
  return res
}

/**
 * `p` with the voice's corner and median F0 RESOLVED: as passed, or — when
 * `cornerHz` is absent — measured here on the region (one cached entry, keyed
 * on its samples).
 *
 * ⚠ EVERY CACHE KEY IS BUILT FROM THE RESOLVED PARAMS. Keyed on `p` as passed,
 * a region measured with the profile absent (the panel's first measurement)
 * and then with the measured values handed back (every later one) read as two
 * different inputs, so the first knob move after a new region missed every
 * cache: the Body guide re-solved from scratch (6 LA-2A renders, ~1.5 s on
 * 30 s of narration) for an answer it already had.
 */
function withVoiceProfile(channels, sampleRate, p, hash, C) {
  if (p.cornerHz !== undefined) return p
  const key = `${sampleRate}|${channels.length}|${channels[0]?.length ?? 0}|${hash}`
  if (C.profile?.key !== key) {
    // ⚠ Read BEFORE anything renders: SPEED AUTO takes the 1176's release
    // from the F0, and a makeup measured at another release is stale.
    const profile = measureVoiceProfile(channels, sampleRate)
    C.profile = { key, value: { cornerHz: profile?.cornerHz ?? null, voiceF0Hz: profile?.medianF0Hz ?? null } }
  }
  return { ...p, ...C.profile.value }
}

/**
 * THE CACHES, ONE SET PER OWNER (`p.owner`: the VoxPressor copy measuring,
 * absent = one shared set). Each holds ONE entry per kind — a panel measures
 * one region at a time — and a set was module-wide until the guides moved to a
 * call of their own: two copies (chain slots, or a slot and the solo panel)
 * measuring in turn then evicted each other's entries BETWEEN a measurement
 * and its guides, and the guides re-rendered Peaks → Body cold (~1–2 s). The
 * most recently used `MAX_CACHE_OWNERS` sets are kept.
 *
 * - `upstream`: Peaks → Body → De-ess (see `measureVoxPressor`)
 * - `parallel`: the Parallel solve (see `parallelKey`)
 * - `body`: Peaks → Body (`measureThroughBody`)
 * - `guide` / `bodyGuide`: the knobs' guides (`solvePeaksGuide`, `solveBodyGuide`)
 * - `profile`: the voice profile measured here (`withVoiceProfile`)
 */
const MAX_CACHE_OWNERS = 6
const cacheSets = new Map()
function cachesFor(owner) {
  const id = owner ?? ''
  let C = cacheSets.get(id)
  if (C) cacheSets.delete(id)
  else C = { upstream: null, parallel: null, body: null, lean: null, guide: null, bodyGuide: null, profile: null }
  cacheSets.set(id, C)
  while (cacheSets.size > MAX_CACHE_OWNERS) cacheSets.delete(cacheSets.keys().next().value)
  return C
}

/** What Body hears apart from its own knob: the Peaks → Body key without Body's knob and makeup. */
const BODY_GUIDE_SKIP = new Set([...['deEss', 'deEssOn', 'measureUntil'], 'bodyPeakReduction', 'bodyOn', 'bodyGuidePrRange'])
function bodyGuideKey(channels, sampleRate, p, up, hash) {
  return `${upstreamKey(channels, sampleRate, p, hash, BODY_GUIDE_SKIP)}|${up.out.cornerHz}|${up.out.voiceF0Hz}|${JSON.stringify(p.bodyGuidePrRange)}`
}

/** Forget them — for tests that time or compare cold measurements. */
export function clearVoxPressorMeasureCache() {
  cacheSets.clear()
}

/**
 * What the Peaks stage's render reads apart from its drive: the region, the
 * file's alignment, the voice's corner and F0 (as measured upstream) and the
 * 1176's own settings. The Peaks knob is NOT in it — the guide is the same at
 * every knob position, which is what lets it be cached.
 */
const GUIDE_SKIP = new Set(['peaksAlignDb', 'peaksOn', 'peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb'])
function guideKey(channels, sampleRate, p, up, hash) {
  return `${sampleRate}|${channels.length}|${channels[0]?.length ?? 0}|${hash}|${peaksGuideParamsKey(p, up.out.cornerHz, up.out.voiceF0Hz)}`
}

/**
 * The params a Peaks guide depends on, as a string — the panel keys its own
 * request on it (with the region), so a knob move that cannot change the guide
 * asks for nothing.
 */
export function peaksGuideParamsKey(p, cornerHz = p.cornerHz ?? null, voiceF0Hz = p.voiceF0Hz ?? null) {
  const params = { align: p.bodyAlignDb, range: p.peaksGuideRangeDb, corner: cornerHz, f0: voiceF0Hz }
  for (const k of Object.keys(p).sort()) if (k.startsWith('peaks') && !GUIDE_SKIP.has(k) && k !== 'peaksGuideRangeDb') params[k] = p[k]
  return JSON.stringify(params)
}

/** The same for the Body guide: everything Body hears but its own knob. */
export function bodyGuideParamsKey(p) {
  const params = {}
  for (const k of Object.keys(p).sort()) {
    if (k.startsWith('parallel') || NOT_UPSTREAM.has(k) || BODY_GUIDE_SKIP.has(k)) continue
    params[k] = p[k]
  }
  return `${JSON.stringify(params)}|${JSON.stringify(p.bodyGuidePrRange)}`
}

/**
 * Params the Parallel stage alone reads, or that the upstream solve overrides
 * or only starts from: none of them can change Peaks, Body or De-ess.
 * `bodyMakeupGuess` only warm-starts a solve that converges inside 0.05 dB
 * either way; the measured makeups and restores are replaced by `base`.
 */
const NOT_UPSTREAM = new Set([
  'density', 'outputDb', 'listen', 'bodyMakeupGuess', 'sourcePeakDb', 'makeupDb',
  'peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb', 'bodyMakeupDb', 'bodyCeilingDb',
  'deEssLevelOffsetDb', 'peaksGuideRangeDb', 'measureUntil', 'outputCeilingDb', 'bodyGuidePrRange', 'owner',
])

function upstreamKey(channels, sampleRate, p, hash = channelsHash(channels), skip = null) {
  const params = {}
  for (const k of Object.keys(p).sort()) {
    if (k.startsWith('parallel') || NOT_UPSTREAM.has(k) || skip?.has(k)) continue
    // The de-esser's level offset is measured here and overrides the panel's.
    params[k] = k === 'deEss' && p.deEss ? { ...p.deEss, levelOffsetDb: undefined } : p[k]
  }
  return `${sampleRate}|${channels.length}|${channels[0]?.length ?? 0}|${hash}|${JSON.stringify(params)}`
}

/** The De-ess params: everything else the upstream key reads, Peaks and Body read. */
const DE_ESS_KEYS = new Set(['deEss', 'deEssOn', 'measureUntil'])
function bodyKey(channels, sampleRate, p, hash) {
  return upstreamKey(channels, sampleRate, p, hash, DE_ESS_KEYS)
}

/** FNV-1a over every sample's bits: ~1.3 M samples per 30 s mono, a few ms. */
function channelsHash(channels) {
  let h = 0x811c9dc5
  for (const c of channels) {
    const u = new Uint32Array(c.buffer, c.byteOffset, c.length)
    for (let i = 0; i < u.length; i++) {
      h ^= u[i]
      h = Math.imul(h, 0x01000193)
    }
  }
  return (h >>> 0).toString(16)
}

/**
 * Peaks → Body → De-ess: their readouts, makeups, restores and the de-esser's
 * output, everything the Parallel stage reads. Never mutated by the caller.
 */
function measureUpstream(channels, sampleRate, p, hash, C) {
  // The Peaks → Body half has its own cache, so the panel's first pass (`measureUntil: 'body'`)
  // is not paid for again by the full pass right after it.
  const bKey = bodyKey(channels, sampleRate, p, hash)
  let st = C.body?.key === bKey ? C.body.value : null
  if (!st) {
    st = measureThroughBody(channels, sampleRate, p)
    C.body = { key: bKey, value: st }
  }
  if (st.silent) return st
  const out = { ...st.out }
  const { afterBody } = st

  // ── DE-ESS ── its thresholds follow the level it HEARS: the Body stage's
  // output, made up, not the source (the De-Esser's `levelOffset` contract).
  out.deEssLevelOffsetDb = levelOffsetDbFor(db(gatedRmsOfChannels(afterBody, sampleRate)))
  let afterDeEss = afterBody
  if (p.deEss && p.deEssOn) {
    afterDeEss = processDeEsserBuffer(afterBody, sampleRate, {
      ...p.deEss, levelOffsetDb: out.deEssLevelOffsetDb,
    }).channelData
  }

  return { ...st, out, afterDeEss }
}

/** Peaks → Body: their readouts, makeups, restores and Body's output. Never mutated by the caller. */
function measureThroughBody(channels, sampleRate, p, { until = 'body' } = {}) {
  // The corner and median F0 arrive RESOLVED (`withVoiceProfile`, which every
  // entry point runs first): passed in by the caller, or measured once there.
  const cornerHz = p.cornerHz ?? null
  const voiceF0Hz = p.voiceF0Hz ?? null
  const base = {
    ...p, oversample: false, listen: 'off', outputDb: 0, makeupDb: 0,
    peaksMakeupDb: 0, peaksCeilingDb: null, bodyMakeupDb: 0, bodyCeilingDb: null,
    voiceF0Hz,
    // The stages after Body are measured offline on their own inputs below;
    // the Peaks / Body renders must not include them. ⚠ That includes the
    // parallel limiter, which holds `sourcePeakDb` whether Parallel is on or
    // not: left set, a previous region's peak limited these renders.
    deEssOn: false, parallelOn: false, density: 0, sourcePeakDb: null,
  }
  if (cornerHz) base.cornerHz = cornerHz
  else delete base.cornerHz
  delete base.peaksGuideRangeDb
  delete base.bodyGuidePrRange
  delete base.owner

  const none = {
    cornerHz, voiceF0Hz, peaksRippleDb: null, sourcePeakDb: null,
    deEssLevelOffsetDb: null,
    parallelAlignDb: null, parallelMakeupDb: null, parallelRestoreDb: 0, parallelCeilingKneeDb: null,
    peaksMakeupDb: 0, peaksCeilingDb: null, peaksRestoreDb: 0,
    bodyMakeupDb: 0, bodyCeilingDb: null, makeupDb: 0,
    peaksDb: 0, peaksBodyDb: 0, bodyDb: 0,
  }
  const inPeak = peakOfChannels(channels)
  if (!(inPeak > 0)) return { out: none, silent: true, peaksBase: base, peaksSample: null, afterPeaks: null, bodyAlignDb: null, bodySample: null }
  // Both stages' limiters hold the SOURCE's peak.
  const ceilingDb = db(inPeak)
  const out = { ...none, sourcePeakDb: ceilingDb }

  // ── PEAKS ──
  let afterPeaks = channels
  let peaksSample = null
  if (p.peaksOn) {
    const ref = referenceBlocks(channels, sampleRate)
    // ONE render of the 1176 stage, at unity: the readouts, the makeup and the
    // stage's output all come from it (see `peaksStage`).
    const raw = renderPeaks(channels, sampleRate, base, {})
    const r = peaksAndBodyDb(channels, raw, sampleRate, ref.loudestIdx, ref.voicedIdx)
    out.peaksDb = r.peaksDb
    out.peaksBodyDb = r.bodyDb
    // The guide's first point, free: this render at this knob's drive.
    if (Number.isFinite(p.peaksAlignDb) && Number.isFinite(p.bodyAlignDb)) {
      peaksSample = { driveDb: p.peaksAlignDb - p.bodyAlignDb, peaksDb: r.peaksDb, bodyDb: r.bodyDb }
    }
    if (until !== 'peaks') out.peaksRippleDb = peaksRippleDb(channels, sampleRate, base)
    const gainDb = percentileMakeupDb(channels, raw)
    const st = peaksStage(raw, gainDb, ceilingDb, sampleRate)
    out.peaksRestoreDb = st.restoreDb
    out.peaksMakeupDb = gainDb + st.restoreDb
    out.peaksCeilingDb = ceilingDb
    afterPeaks = st.out
  }

  // ── BODY ── on what the 1176 stage put out, makeup and all.
  let afterBody = afterPeaks
  // In the chain the kernel takes the Body offset net of the Peaks makeup;
  // rendered alone (Peaks bypassed) it has to be passed that way.
  const bodyAlignDb = bodyAlignFor(p, out.peaksMakeupDb)
  let bodySample = null
  if (p.bodyOn && until !== 'peaks') {
    const midRef = referenceBlocks(afterPeaks, sampleRate)
    /**
     * The LA-2A stage's own makeup (its Gain, before the valve — so the plan
     * iterates renders), limiter at the source peak, and peak restore, which
     * lands as the gain between the LA-2A and its limiter (`makeupDb`).
     *
     * ⚠ THREE RENDERS BECAME ONE OR TWO, and each saving rests on a fact about
     * this kernel, measured: (1) its gain reduction does not depend on its
     * makeup (0.000000 dB apart at 0 and +6), so the readout's meter comes
     * from whichever render the plan makes first; (2) the plan starts from
     * the caller's last answer (`p.bodyMakeupGuess`), so a knob move usually
     * converges in one render; (3) the CONVERGED RENDER IS KEPT AS THE STAGE —
     * its makeup is the rendered value, within the plan's 0.05 dB tolerance of
     * the next step — and the limiter and the restore run offline on it, as
     * the 1176 stage's do, instead of a final kernel render.
     */
    let first = null
    let last = null
    solveMakeupPlan({
      channelData: afterPeaks,
      render: (chs, extra) => {
        const rr = renderBody(chs, sampleRate, base, bodyAlignDb, extra, { meter: first === null })
        if (first === null) first = rr
        return rr.channelData
      },
      onRender: (o, makeupDb) => { last = { out: o, makeupDb } },
      initialDb: p.bodyMakeupGuess,
      gainKey: 'bodyMakeupDb',
      reference: 'percentile',
      minDb: -24,
      maxDb: 24,
    })
    // A region whose 99.9th percentile is zero (a lone click in silence) has
    // no makeup to solve and the plan renders nothing: render it at unity, so
    // the meter, the restore and the stages after it still see Body's output.
    if (!last) {
      first = renderBody(afterPeaks, sampleRate, base, bodyAlignDb, { bodyMakeupDb: 0 }, { meter: true })
      last = { out: first.channelData, makeupDb: 0 }
    }
    out.bodyMakeupDb = last.makeupDb
    out.bodyCeilingDb = ceilingDb
    out.makeupDb = restoreToCeilingDb(ceilingDb, db(peakOfChannels(limitChannels(last.out, ceilingDb, sampleRate))))
    afterBody = limitChannels(scaleChannels(last.out, out.makeupDb), ceilingDb, sampleRate)
    // Average cell reduction over the voiced blocks, from the cell's own meter
    // (one value per 128-sample kernel block).
    out.bodyDb = bodyAvgGrDb(first, midRef.voicedIdx, sampleRate)
    // The Body guide's first point, free: this render at this knob's PR.
    if (Number.isFinite(p.bodyPeakReduction)) bodySample = { driveDb: p.bodyPeakReduction, grDb: out.bodyDb }
  }

  return { out, afterBody, voiceF0Hz, ceilingDb, silent: false, peaksBase: base, peaksSample, afterPeaks, bodyAlignDb, bodySample }
}

/**
 * The parallel 1176's wet gain (linear, on its Output) that puts the BLEND's
 * 99.9th percentile on the input's — the LA-2A mix law, `percentileBlendGain`.
 * The wet path is rendered as the kernel plays it: oversampled, its detector
 * fed by `ParallelDetector`, at unity Output and Mix 1; the input is padded by
 * the latency and the delay dropped, so dry and wet pair sample for sample.
 * Returns `{ g, wet }`: g 0 (and no wet) when there is nothing to solve (a
 * zero percentile).
 */
function parallelWetGain(channels, sampleRate, fetParams, p) {
  const inRef = percentileOfChannels(channels, MAKEUP_PERCENTILE)
  if (!(inRef > 0)) return { g: 0, wet: null }
  const fet = new FET1176Kernel(sampleRate)
  // No ceiling: the solve measures below it, as every makeup solve does.
  fet.setParams({ ...fetParams, mix: 1, outputGainDb: 0, oversample: true, ceilingDb: null })
  const det = parallelSibEmphOf(p) ? new ParallelDetector(sampleRate) : null
  const lat = fet.latencySamples
  const len = channels[0].length
  const total = len + lat
  const padded = channels.map((c) => { const q = new Float32Array(total); q.set(c); return q })
  const wet = channels.map(() => new Float32Array(total))
  for (let o = 0; o < total; o += 128) {
    const n = Math.min(128, total - o)
    const ins = padded.map(c => c.subarray(o, o + n))
    fet.process(ins, wet.map(c => c.subarray(o, o + n)), n, det ? det.process(ins, n) : undefined)
  }
  // The copy's de-esser, at unity Output: it is homogeneous (a ratio
  // detector), so the makeup the blend solve finds commutes with it.
  deEssChannels(wet, sampleRate, parallelDeEssDepthDb(p), p.parallelDeEssMode)
  const w = wet.map(c => c.subarray(lat, lat + len))
  const scratch = channels.map(() => new Float32Array(len))
  const g = percentileBlendGain(channels, w, fetParams.mix, inRef, -48, 48, scratch)
  return g > 0 ? { g, wet: w } : { g: 0, wet: null }
}

/** The parallel 1176's makeup and its blend at that makeup (null when unsolvable). */
function parallelFetSolve(channels, sampleRate, p) {
  const fetParams = parallelFetParams(p)
  const { g, wet } = parallelWetGain(channels, sampleRate, fetParams, p)
  if (!wet) return { makeupDb: -inputDriveDbForKnob(PARALLEL_INPUT_KNOB), blend: null }
  const blend = blendInto(channels.map(c => new Float32Array(c.length)), channels, wet, fetParams.mix, g)
  return { makeupDb: 20 * Math.log10(g), blend }
}

/**
 * The parallel LA-2A's makeup (its Gain, before the valve) and its blend.
 * ⚠ ITERATED, NOT CLOSED FORM: the valve sits after the Gain, so the output is
 * not affine in the makeup — `solveMakeupPlan`'s blended path, as LA Vintage
 * 2A's own Mix solve. Base rate, the Body stage's measurement convention; the
 * final blend is one more render at the solved makeup, through the kernel's
 * own dry path.
 */
function parallelLa2aSolve(channels, sampleRate, p) {
  // No ceiling: the solve (and the blend the knee is sized from) measures below it.
  const base = { ...parallelLa2aParams(p), oversample: false, ceilingDb: null }
  // Its own detector, as the kernel runs it (no sidechain).
  const deEssDb = parallelDeEssDepthDb(p)
  /**
   * With the copy's de-esser on, every render is the COPY (Mix 1) de-essed, as
   * the kernel plays it; the solver asks for Mix 1 renders below Mix 1 anyway,
   * and at Mix 1 the copy is the output. The final blend is then summed here,
   * as the kernel sums it.
   */
  const render = deEssDb > 0
    ? (chs, extra) => deEssChannels(renderLa2a(chs, sampleRate, { ...base, ...extra, mix: 1 }), sampleRate, deEssDb, p.parallelDeEssMode)
    : (chs, extra) => renderLa2a(chs, sampleRate, { ...base, ...extra })
  const plan = solveMakeupPlan({
    channelData: channels, render, gainKey: 'gainDb', mixKey: 'mix', mix: base.mix,
    reference: 'percentile', minDb: -24, maxDb: 24,
    // The panel's last answer for this compressor (`parallelMakeupGuess`): a
    // knob move then usually converges in one wet render instead of up to four.
    initialDb: p.parallelMakeupGuess,
  })
  if (plan.ceilingDb === null) return { makeupDb: 0, blend: null }
  const blend = deEssDb > 0
    ? blendInto(channels.map(c => new Float32Array(c.length)), channels, render(channels, { gainDb: plan.makeupDb }), base.mix, 1)
    : render(channels, { gainDb: plan.makeupDb })
  return { makeupDb: plan.makeupDb, blend }
}

/** The Parallel copy's de-esser over whole channels, in place (`dsp/parallelDeEsser.js`). */
function deEssChannels(channels, sampleRate, depthDb, mode) {
  if (!(depthDb > 0)) return channels
  const d = new ParallelDeEsser(sampleRate)
  d.setDepthDb(depthDb)
  d.setMode(mode)
  const len = channels[0].length
  for (let o = 0; o < len; o += 128) {
    const n = Math.min(128, len - o)
    d.process(channels.map(c => c.subarray(o, o + n)), n)
  }
  return channels
}

function renderLa2a(channels, sampleRate, params) {
  const k = new LA2AKernel(sampleRate)
  k.setParams(params)
  const len = channels[0].length
  const out = channels.map(() => new Float32Array(len))
  for (let o = 0; o < len; o += 128) {
    const n = Math.min(128, len - o)
    k.process(channels.map(c => c.subarray(o, o + n)), out.map(c => c.subarray(o, o + n)), n)
  }
  return out
}

function scaleChannels(chs, gainDb) {
  if (!gainDb) return chs
  const k = 10 ** (gainDb / 20)
  return chs.map((c) => {
    const q = new Float32Array(c.length)
    for (let i = 0; i < c.length; i++) q[i] = c[i] * k
    return q
  })
}

/**
 * The 1176 stage's percentile makeup, in CLOSED FORM: its Output is the last
 * multiply on its path at Mix 1, so the stage's output is `raw · g` exactly and
 * the 99.9th percentile scales with it — one render answers it, as LA Classic
 * 76's own plan does (`computeFET1176AutoMakeupPlan`). Iterating renders here
 * cost four or five of them for the same number.
 */
function percentileMakeupDb(input, raw) {
  const a = percentileOfChannels(input, MAKEUP_PERCENTILE)
  const b = percentileOfChannels(raw, MAKEUP_PERCENTILE)
  if (!(a > 0) || !(b > 0)) return 0
  return Math.max(-24, Math.min(24, db(a) - db(b)))
}

/**
 * The 1176 stage at a makeup, from its unity render: `raw` scaled, into the
 * limiter at `ceilingDb`, with the peak restore that puts the stage's peak on
 * the ceiling — all offline on the samples, no kernel render. The kernel
 * applies the same gain on its Output and the same limiter
 * (`limitChannels` is that limiter, run whole), so this is the chain to
 * float rounding.
 *
 * @returns {{ restoreDb: number, out: Float32Array[] }}
 */
function peaksStage(raw, gainDb, ceilingDb, sampleRate) {
  const scale = (g) => raw.map((c) => {
    const k = 10 ** (g / 20)
    const q = new Float32Array(c.length)
    for (let i = 0; i < c.length; i++) q[i] = c[i] * k
    return q
  })
  let out = limitChannels(scale(gainDb), ceilingDb, sampleRate)
  const restoreDb = restoreToCeilingDb(ceilingDb, db(peakOfChannels(out)))
  // A restore only ever lifts a stage that landed under the ceiling, so it
  // gives the limiter nothing new; re-run so the samples are the kernel's.
  if (restoreDb !== 0) out = limitChannels(scale(gainDb + restoreDb), ceilingDb, sampleRate)
  return { restoreDb, out }
}

/**
 * Where the gain modulation is measured: motion of the 1176's gain faster than
 * this is distortion, slower is compression. Reasoned: under any voice's F0,
 * over the syllable rate.
 */
export const RIPPLE_SPLIT_HZ = 20
/**
 * The panel warns past this much gain-ripple product, dB re the voice.
 *
 * ⚠ REASONED, NOT AUDITIONED, AND THE METRIC CANNOT SEPARATE RIPPLE FROM THE
 * ATTACK'S CATCH: on real speech it rises with how hard Peaks works as much as
 * with speed (owner's clips, Peaks 3 → 6: −31.0 → −24.5 / −25.7 → −22.9 on
 * AUTO; FAST to GENTLE spans 4.5–5 dB at either). −22 stays quiet on both
 * clips at Peaks 3 at every speed (worst FAST −23.8) and fires on heavy FAST
 * (David Greenberg at Peaks 6, −20.9) and on peaky synthetic narration.
 * ⚠ RESTRICTING IT TO SUSTAINED REDUCTION WAS TRIED AND IS WRONG: a fast
 * release on a low voice recovers fully between cycles, so its AVERAGE
 * reduction stays under 1 dB while it ripples on every cycle — the
 * destructive case, which the restricted version scored as nothing.
 */
export const PEAKS_RIPPLE_WARN_DB = -22

/**
 * The 1176 stage's GAIN RIPPLE, dB re the voice: the products of its gain
 * moving faster than `RIPPLE_SPLIT_HZ` (its gain divided by its own 20 Hz
 * zero-phase smoothing, minus one), weighted by the voice it multiplies.
 *
 * ⚠ READ FROM THE GAIN ITSELF, NOT FROM THE AUDIO. A residual against the
 * input over short windows barely moved with the release on real speech
 * (−27.7 vs −28.7 dB), because it counts the attack's legitimate catch as much
 * as the ripple. The detector reads only its sidechain, so the kernel is run
 * on a CONSTANT with the voice as its detector and its output is g(t) exactly.
 */
export function peaksRippleDb(channels, sampleRate, base) {
  const k = new VoxPressorKernel(sampleRate)
  k.setParams({ ...base, peaksOn: true, bodyOn: false, oversample: false, peaksMakeupDb: 0 })
  const n = channels[0].length
  const sc = k.peaksDetector.process(channels, n).slice()
  const g = new Float32Array(n)
  const ones = new Float32Array(128).fill(1)
  for (let o = 0; o < n; o += 128) {
    const len = Math.min(128, n - o)
    k.fet.process([ones.subarray(0, len)], [g.subarray(o, o + len)], len, sc.subarray(o, o + len))
  }
  // Zero-phase two-pole smoothing of the gain (forward, then backward).
  const c = 1 - Math.exp(-2 * Math.PI * RIPPLE_SPLIT_HZ / sampleRate)
  const sm = new Float64Array(n)
  let a = g[0]
  let b = g[0]
  for (let i = 0; i < n; i++) { a += (g[i] - a) * c; b += (a - b) * c; sm[i] = b }
  a = sm[n - 1]
  b = sm[n - 1]
  for (let i = n - 1; i >= 0; i--) { a += (sm[i] - a) * c; b += (a - b) * c; sm[i] = b }
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    let x = 0
    for (const ch of channels) x += ch[i]
    x /= channels.length
    const m = sm[i] > 0 ? g[i] / sm[i] - 1 : 0
    num += m * m * x * x
    den += x * x
  }
  return num > 0 && den > 0 ? 10 * Math.log10(num / den) : -Infinity
}

/** The Body stage's detector offset when rendered with the Peaks stage bypassed. */
export function bodyAlignFor(p, peaksMakeupDb) {
  const a = Number.isFinite(p.bodyAlignDb) ? p.bodyAlignDb : 0
  return p.peaksOn ? a - peaksMakeupDb : a
}

/** The gain that puts a rendered peak back on its ceiling. */
export function restoreToCeilingDb(ceilingDb, peakDb) {
  if (!Number.isFinite(ceilingDb) || !Number.isFinite(peakDb)) return 0
  return Math.max(-24, Math.min(24, ceilingDb - peakDb))
}

/** Render the Peaks stage alone (base rate) — the measurement's and the exact pass's. */
function renderPeaks(channels, sampleRate, base, extra = {}) {
  return processVoxPressorBuffer(channels, sampleRate, {
    ...base, peaksOn: true, bodyOn: false, ...extra,
  }, { compensate: true }).channelData
}

/** Render the Body stage alone (base rate). */
function renderBody(channels, sampleRate, base, alignDb, extra = {}, opts = {}) {
  return processVoxPressorBuffer(channels, sampleRate, {
    ...base, peaksOn: false, bodyOn: true, bodyAlignDb: alignDb, ...extra,
  }, { ...opts, compensate: true })
}

/**
 * EXACT per-stage restores over a WHOLE region, for one longer than the
 * measurement's analysis window. Returns the params with the restores and the
 * ceilings corrected.
 *
 * ⚠ A WINDOW'S PEAK IS ONLY A LOWER BOUND ON THE REGION'S, so a restore
 * derived from it is too generous and pushes the passage it never saw into
 * the limiter (the LA Classic 76 peak-restore lesson in CLAUDE.md). The
 * makeups stay the window's, as every compressor's do; the two restores are
 * re-measured here. The Body stage follows the 1176 stage's new makeup by
 * itself (its offset is taken net of it).
 *
 * @param {object} solved        kernel params with the measurement applied
 * @param {number} sourcePeakDb  the whole region's peak, dBFS
 */
export function measureVoxPressorExact(channels, sampleRate, solved, sourcePeakDb) {
  const base = {
    ...solved, oversample: false, listen: 'off', outputDb: 0, makeupDb: 0,
    // No parallel limiter either: it would hold the WINDOW's peak, which is
    // what this pass exists to replace.
    deEssOn: false, parallelOn: false, density: 0, sourcePeakDb: null,
  }
  let stage1 = channels
  let peaksMakeupDb = 0
  let peaksCeilingDb = null
  let peaksRestoreDb = 0
  if (solved.peaksOn) {
    const gainDb = solved.peaksMakeupDb - solved.peaksRestoreDb
    const raw = renderPeaks(channels, sampleRate, base, { peaksMakeupDb: 0, peaksCeilingDb: null })
    const st = peaksStage(raw, gainDb, sourcePeakDb, sampleRate)
    peaksRestoreDb = st.restoreDb
    peaksMakeupDb = gainDb + peaksRestoreDb
    peaksCeilingDb = sourcePeakDb
    stage1 = st.out
  }
  let bodyCeilingDb = null
  let makeupDb = 0
  if (solved.bodyOn) {
    bodyCeilingDb = sourcePeakDb
    // The same arithmetic as `measureVoxPressor`: the LA-2A at its makeup,
    // then the limiter offline.
    const out = renderBody(stage1, sampleRate, base, bodyAlignFor(solved, peaksMakeupDb), {
      bodyMakeupDb: solved.bodyMakeupDb, bodyCeilingDb: null,
    }).channelData
    makeupDb = restoreToCeilingDb(bodyCeilingDb, db(peakOfChannels(limitChannels(out, bodyCeilingDb, sampleRate))))
  }
  return {
    ...solved,
    peaksMakeupDb, peaksCeilingDb, peaksRestoreDb,
    bodyCeilingDb,
    makeupDb,
    sourcePeakDb,
  }
}

/**
 * `measureVoxPressorExact`'s decisions apart from the audio, for a region too
 * long to hold (audio/voxPressorExactStream.js reads it once per pass): a
 * generator that asks for a pass — `{ upTo: 'peaks' | 'body', peaksGainDb,
 * bodyAlignDb }` — is sent the peak that pass ends on, dBFS, and returns the
 * params `measureVoxPressorExact` returns. Pinned to it by a test.
 */
export function* voxExactSteps(solved, sourcePeakDb) {
  let peaksMakeupDb = 0
  let peaksCeilingDb = null
  let peaksRestoreDb = 0
  let peaksGainDb = 0
  if (solved.peaksOn) {
    const gainDb = solved.peaksMakeupDb - solved.peaksRestoreDb
    peaksRestoreDb = restoreToCeilingDb(sourcePeakDb, yield { upTo: 'peaks', peaksGainDb: gainDb })
    peaksMakeupDb = gainDb + peaksRestoreDb
    peaksGainDb = peaksMakeupDb
    peaksCeilingDb = sourcePeakDb
  }
  let bodyCeilingDb = null
  let makeupDb = 0
  if (solved.bodyOn) {
    bodyCeilingDb = sourcePeakDb
    makeupDb = restoreToCeilingDb(bodyCeilingDb, yield {
      upTo: 'body', peaksGainDb, bodyAlignDb: bodyAlignFor(solved, peaksMakeupDb),
    })
  }
  return {
    ...solved,
    peaksMakeupDb, peaksCeilingDb, peaksRestoreDb,
    bodyCeilingDb,
    makeupDb,
    sourcePeakDb,
  }
}
