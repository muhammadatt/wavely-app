/**
 * Spectral denoise — the pure-DSP pieces (no Web Audio, no worklet).
 *
 * A noise-PROFILE denoiser in the STFT domain: the noise's power spectrum is
 * learned once from room tone, and every frame each bin is turned down by the
 * Ephraim–Malah MMSE log-spectral-amplitude gain (MMSE-LSA, 1985), with the
 * a priori SNR from the "decision-directed" estimate. That pairing is what
 * keeps the residual from twinkling ("musical noise") the way plain spectral
 * subtraction does; a gain floor (Reduction) and gain smoothing finish it.
 *
 * It removes STATIONARY noise — hiss, fans, HVAC, preamp noise, steady room
 * tone. Noise that changes from moment to moment (traffic, keyboards, babble)
 * is not in a fixed profile and passes through; that is the server's DF3.
 *
 * Framing is StftProcessor's (dsp/stft.js): periodic Hann, 2048 / 512, rfft
 * unscaled. The profile is learned with the same window and transform, so its
 * units are the kernel's |X|² exactly and no scaling ever crosses the two.
 */

import { getFFT, rfftBinCount } from './fft.js'
import { hannPeriodic } from './stft.js'

export const DENOISE_FFT_SIZE = 2048
export const DENOISE_HOP_SIZE = 512

/** Decision-directed smoothing (Ephraim–Malah's 0.98). */
export const DD_ALPHA = 0.98
/** Floor on the a priori SNR, −25 dB: below it the gain rule is all floor anyway. */
export const XI_MIN = 10 ** (-25 / 10)

// ── Exponential integral E1(x), x > 0 ──────────────────────────────────────
//
// Abramowitz & Stegun 5.1.53 (x ≤ 1, |ε| < 2e-7) and 5.1.56 (x ≥ 1,
// |ε| < 5e-5). The gain uses exp(E1/2), so an absolute error of 5e-5 in E1 is
// a relative gain error of 2.5e-5 — 0.0002 dB.
export function expint1(x) {
  if (!(x > 0)) return Infinity
  if (x <= 1) {
    return -Math.log(x) - 0.57721566
      + x * (0.99999193 + x * (-0.24991055 + x * (0.05519968 + x * (-0.00976004 + x * 0.00107857))))
  }
  const num = x * x + 2.334733 * x + 0.250621
  const den = x * x + 3.330657 * x + 1.681534
  return (num / den) * Math.exp(-x) / x
}

/**
 * MMSE-LSA gain for one bin from the a priori SNR ξ and a posteriori SNR γ,
 * capped at 1 (the rule can exceed unity at very low γ, which would ADD noise).
 */
export function lsaGain(xi, gamma) {
  const r = xi / (1 + xi)
  const v = Math.max(r * gamma, 1e-8)
  // Past v ≈ 20, E1 < 1e-10: the exp is 1 to double precision.
  const g = v > 20 ? r : r * Math.exp(0.5 * expint1(v))
  return g > 1 ? 1 : g
}

/**
 * The ξ floor for a Reduction: the default XI_MIN, or lower once Reduction asks
 * for more than the gain rule can give at it.
 *
 * ⚠ At ξ = XI_MIN (−25 dB) the LSA gain on a noise-only bin bottoms out near
 * −21 to −28 dB (−21.5 at γ −6 dB, a +6 dB Threshold), and the kernel's gain is
 * floor + (1 − floor)·G, so Reduction past ~20 dB did almost nothing: 25, 30
 * and 40 measured alike. Here ξmin is lowered until the MEDIAN noise bin
 * (γ = ln 2 / threshold — |X|² of noise is exponential) gets a gain
 * `XI_FLOOR_MARGIN_DB` under the floor, so the floor term decides and the cut
 * reaches the knob. Never above XI_MIN, so where the old floor already
 * reached the knob nothing changes, bit for bit.
 */
export const XI_FLOOR_MARGIN_DB = 6
export function xiMinFor(floorLin, thresholdLin, marginDb = XI_FLOOR_MARGIN_DB) {
  const gammaT = Math.LN2 / thresholdLin
  const target = floorLin * 10 ** (-marginDb / 20)
  if (lsaGain(XI_MIN, gammaT) <= target) return XI_MIN
  // lsaGain rises with ξ at fixed γ: bisect log ξ in [−150, −25] dB.
  let lo = -150, hi = -25
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi)
    if (lsaGain(10 ** (mid / 10), gammaT) > target) hi = mid
    else lo = mid
  }
  return 10 ** (hi / 10)
}

/**
 * Over-subtraction in the decision-directed ML term, ξ = α·Â²/N + (1−α)·max(γ − β, 0):
 * β as a function of Reduction (dB). 1 (the textbook rule) up to
 * OVERSUB_FROM_DB, then OVERSUB_PER_DB more per dB.
 *
 * WHY: noise is not a level but a spread — in any frame a share of its bins
 * crosses the threshold (γ > 1), gets ξ from the ML term and an LSA gain
 * near −20 dB however low the floor is. Those bins carried most of what was
 * left, so past ~30 dB the Reduction knob stopped acting unless Threshold was
 * raised too (Threshold +3: R20 / 40 / 60 took steady noise down 15 / 24 / 25 dB).
 * With β they read as noise up to β times the threshold and go to the floor:
 * 15 / 36 / 55 dB. Voice is far above β and keeps its ξ; on a synthetic voice
 * whose syllables decay into the noise, the decaying tails lost 0.3 dB more
 * at R40 against 1.3 dB for Threshold +6, the other way to that depth.
 * Constants reasoned on synthetic material, not auditioned.
 */
export const OVERSUB_FROM_DB = 20
export const OVERSUB_PER_DB = 0.2
export function overSubtractionFor(reductionDb) {
  return 1 + OVERSUB_PER_DB * Math.max(0, reductionDb - OVERSUB_FROM_DB)
}

// ── Noise profile ───────────────────────────────────────────────────────────

/** Frames under this RMS are digital silence (edits, padding, a stopped transport), never room tone. */
export const SILENCE_FLOOR_DB = -100

/**
 * The most frames whose spectra the profile's per-bin median is taken over.
 * Past it the chosen frames are thinned evenly: 4096 samples put a median
 * within ~0.1 dB of the full set's, and keep the worker's memory to ~17 MB
 * (a ten-minute selection of room tone is 51 000 frames).
 */
export const PROFILE_MEDIAN_MAX_FRAMES = 4096

/** Frames, spread across the whole input, whose band levels give the speech's per-band level. */
export const SPEECH_BAND_FRAMES = 2048

/**
 * Octave bands for the per-band check, centre Hz. The warning reads only the
 * ones speech lives in (`SPEECH_BAND_CENTRES`); the rest are reported.
 */
export const PROFILE_BAND_CENTRES = [125, 250, 500, 1000, 2000, 4000, 8000]
export const SPEECH_BAND_CENTRES = [250, 500, 1000, 2000, 4000]

/** Percentile of all frames' band level read as the speech's level in that band. */
export const SPEECH_BAND_PERCENTILE = 0.9

/**
 * Median of a periodogram bin of Gaussian noise is ln 2 of its mean (|X|² is
 * exponentially distributed), so the per-bin median is divided by ln 2 to read
 * as the mean would on clean noise — the profile on a clean file is unchanged
 * in expectation, while a few frames of speech in the set barely move it.
 */
const MEDIAN_TO_MEAN = 1 / Math.LN2

/** In-place quickselect: the k-th smallest of a[0..n). */
function selectKth(a, n, k) {
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1]
    let i = lo
    let j = hi
    while (i <= j) {
      while (a[i] < pivot) i++
      while (a[j] > pivot) j--
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j-- }
    }
    if (k <= j) hi = j
    else if (k >= i) lo = i
    else return a[k]
  }
  return a[k]
}

function medianOf(a, n) {
  if (n === 0) return 0
  const m = n >> 1
  const hi = selectKth(a, n, m)
  if (n & 1) return hi
  let lo = -Infinity
  for (let i = 0; i < m; i++) if (a[i] > lo) lo = a[i]
  return 0.5 * (lo + hi)
}

/** Bin ranges of the octave bands at `centres`, for an rfft of `fftSize` at `sampleRate`. */
function octaveBandBins(centres, fftSize, sampleRate, bins) {
  return centres.map(c => {
    const lo = Math.max(1, Math.ceil((c / Math.SQRT2) * fftSize / sampleRate))
    const hi = Math.min(bins - 1, Math.floor((c * Math.SQRT2) * fftSize / sampleRate))
    return { centre: c, lo, hi }
  }).filter(b => b.hi >= b.lo)
}

// ── AUTO: the quietest steady noise ──────────────────────────────────────────

/**
 * How much noise AUTO learns from. A stationary profile needs a few seconds at
 * most (a median over ~170 overlapping frames); taking a fixed share of the
 * file instead took minutes on a chapter and reached into breaths and word
 * tails to fill it. Reasoned.
 */
export const AUTO_NOISE_SECONDS = 2
/**
 * A frame is STEADY when every frame within ±AUTO_STEADY_WINDOW_S of it is
 * there (none digitally silent) and their RMS levels span at most
 * AUTO_STEADY_SPREAD_DB. Steady noise read in 46 ms frames moves well under a
 * dB (white) to ~1.5 dB (rumble-heavy); a breath, a word's tail or a syllable
 * rises and falls by far more within 200 ms. Reasoned.
 */
export const AUTO_STEADY_WINDOW_S = 0.1
export const AUTO_STEADY_SPREAD_DB = 3
/**
 * Steady frames are taken only within this many dB of the quietest ones: a
 * held vowel is steady too, and on a file with little room tone it would
 * otherwise fill the quota. Reasoned.
 */
export const AUTO_STEADY_RANGE_DB = 6

/**
 * The quietest steady frames, up to `take`, in frame order — or null when
 * fewer than `minFrames` qualify. `levels` is [{ f, db }] for every non-silent
 * frame, in frame order; `broken` (per frame, optional) marks frames that are
 * not continuous audio (they straddle a join), which no window may hold.
 */
export function quietestSteadyFrames(levels, frameCount, {
  take,
  broken = null,
  minFrames = 16,
  halfWidth = 9,
  spreadDb = AUTO_STEADY_SPREAD_DB,
  rangeDb = AUTO_STEADY_RANGE_DB,
} = {}) {
  const dbAt = new Float64Array(frameCount).fill(NaN)
  for (const l of levels) if (!broken?.[l.f]) dbAt[l.f] = l.db
  const steady = []
  for (const l of levels) {
    const a = l.f - halfWidth, b = l.f + halfWidth
    if (a < 0 || b >= frameCount) continue
    let lo = Infinity, hi = -Infinity, ok = true
    for (let g = a; g <= b; g++) {
      const v = dbAt[g]
      if (Number.isNaN(v)) { ok = false; break }
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    if (ok && hi - lo <= spreadDb) steady.push(l)
  }
  if (steady.length < minFrames) return null
  const byLevel = steady.slice().sort((x, y) => x.db - y.db)
  // Anchored on the QUIETEST steady frame: anchored on the minFrames-th, a
  // pause too short to supply minFrames let a held vowel set the ceiling, and
  // the vowel (the majority) became the profile's median.
  const ceiling = byLevel[0].db + rangeDb
  if (byLevel[minFrames - 1].db > ceiling) return null
  const picked = []
  for (const l of byLevel) {
    if (picked.length >= take || l.db > ceiling) break
    picked.push(l)
  }
  return picked.sort((x, y) => x.f - y.f)
}

/**
 * Learn a noise profile from mono samples.
 *
 * `mode`:
 *   'auto' — the quietest STEADY noise, up to `targetSeconds` (AUTO_NOISE_SECONDS)
 *            of it: see quietestSteadyFrames. Only when no part of the input is
 *            steady does it fall back to the quietest `quietFraction` of frames
 *            (`fallback: true`).
 *   'all'  — every non-silent frame: the caller says the samples ARE room tone.
 * `joins`: sample offsets where one span of the file ends and another starts
 *   (the caller joined them); AUTO's steady windows never cross one.
 *
 * The profile is the per-bin MEDIAN of the chosen frames' power (÷ ln 2, see
 * MEDIAN_TO_MEAN), not the mean: on a file with few clean pauses the quietest
 * tenth takes in breaths, word tails and quiet syllables, and a mean is pulled
 * up by them — most where speech is strongest — which lifts the threshold over
 * quiet speech. A median ignores a minority of such frames.
 *
 * It also MEASURES how clean the chosen frames were, for the panel's warning:
 *   bands[]   per octave band, the speech's level (the 90th percentile of every
 *             frame's band level) against the profile's — `gapDb`;
 *   worstGap  the smallest gap among the speech bands (250 Hz–4 kHz);
 *   excessDb  how far the chosen frames' MEAN sits above the median-based
 *             profile over the speech bands (median across their bins). Clean
 *             stationary noise reads ~0 dB; speech in the set pushes the mean
 *             and not the median, so it reads high — a direct sign of it.
 *
 * Passes: frame RMS (no FFT); spectra of the chosen frames (thinned to
 * PROFILE_MEDIAN_MAX_FRAMES); spectra of SPEECH_BAND_FRAMES frames spread over
 * the whole input for the speech's band levels.
 *
 * Returns { ok, reason?, profile (Float32Array, |X|² per bin), frames,
 *           noiseDb, speechDb, gapDb, bands, worstGapDb, worstGapHz, excessDb }
 *           — levels are frame RMS, dBFS (noiseDb the chosen frames' median).
 */
export function learnNoiseProfile(samples, {
  mode = 'auto',
  quietFraction = 0.1,
  targetSeconds = AUTO_NOISE_SECONDS,
  fftSize = DENOISE_FFT_SIZE,
  hopSize = DENOISE_HOP_SIZE,
  minFrames = 16,
  withFrames = false,
  sampleRate = 44100,
  joins = null,
} = {}) {
  const bins = rfftBinCount(fftSize)
  const n = samples.length
  const frameCount = n >= fftSize ? Math.floor((n - fftSize) / hopSize) + 1 : 0
  if (frameCount < minFrames) return { ok: false, reason: 'too-short', frames: 0 }

  // Pass 1: frame RMS in dB, digital silence excluded.
  const levels = []
  for (let f = 0; f < frameCount; f++) {
    const o = f * hopSize
    let acc = 0
    for (let i = 0; i < fftSize; i++) acc += samples[o + i] * samples[o + i]
    const db = 10 * Math.log10(acc / fftSize + 1e-30)
    if (db > SILENCE_FLOOR_DB) levels.push({ f, db })
  }
  if (levels.length < minFrames) return { ok: false, reason: 'silent', frames: 0 }

  const sorted = levels.map(l => l.db).sort((a, b) => a - b)
  const quantile = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const speechDb = quantile(0.9)

  let chosen
  let cutDb = Infinity
  let fallback = false
  if (mode === 'all') {
    chosen = levels
  } else {
    // Frames that straddle a join between spans (samples ending one place
    // and starting another) are not continuous audio: no steady window may
    // hold one, so none bridges two stretches of the file.
    let broken = null
    if (joins?.length) {
      broken = new Uint8Array(frameCount)
      for (const j of joins) {
        const lo = Math.max(0, Math.floor((j - fftSize) / hopSize) + 1)
        const hi = Math.min(frameCount - 1, Math.ceil(j / hopSize) - 1)
        for (let f = lo; f <= hi; f++) broken[f] = 1
      }
    }
    chosen = quietestSteadyFrames(levels, frameCount, {
      broken,
      take: Math.max(minFrames, Math.round(targetSeconds * sampleRate / hopSize)),
      minFrames,
      halfWidth: Math.max(1, Math.round(AUTO_STEADY_WINDOW_S * sampleRate / hopSize)),
    })
    if (!chosen) {
      // No stretch of the file is steady enough: the quietest share, as before,
      // and the excess check below will say the result is not steady noise.
      fallback = true
      const take = Math.max(minFrames, Math.floor(levels.length * quietFraction))
      const cut = sorted[Math.min(sorted.length - 1, take - 1)]
      chosen = levels.filter(l => l.db <= cut).slice(0, take)
    }
    for (const c of chosen) cutDb = cutDb === Infinity ? c.db : Math.max(cutDb, c.db)
  }

  const fft = getFFT(fftSize)
  const win = hannPeriodic(fftSize)
  const frame = new Float64Array(fftSize)
  const re = new Float64Array(bins)
  const im = new Float64Array(bins)
  const spectrum = (f, out, offset, stride) => {
    const o = f * hopSize
    for (let i = 0; i < fftSize; i++) frame[i] = samples[o + i] * win[i]
    fft.rfft(frame, re, im)
    for (let k = 0; k < bins; k++) out[offset + k * stride] = re[k] * re[k] + im[k] * im[k]
  }
  const thin = (list, max) => {
    if (list.length <= max) return list
    const out = []
    for (let i = 0; i < max; i++) out.push(list[Math.floor((i + 0.5) * list.length / max)])
    return out
  }

  // Pass 2: the chosen frames' spectra, BIN-MAJOR so each bin's run is contiguous
  // for the median; the per-bin mean is kept for the contamination check.
  const used = thin(chosen, PROFILE_MEDIAN_MAX_FRAMES)
  const m = used.length
  const power = new Float32Array(m * bins)
  for (let j = 0; j < m; j++) spectrum(used[j].f, power, j, m)
  const profile = new Float32Array(bins)
  const meanSpec = new Float64Array(bins)
  for (let k = 0; k < bins; k++) {
    const run = power.subarray(k * m, (k + 1) * m)
    let acc = 0
    for (let j = 0; j < m; j++) acc += run[j]
    meanSpec[k] = acc / m
    profile[k] = medianOf(run, m) * MEDIAN_TO_MEAN
  }
  const levelPow = Float64Array.from(chosen, c => 10 ** (c.db / 10))
  const noiseDb = 10 * Math.log10(medianOf(levelPow, levelPow.length) + 1e-30)

  // Pass 3: the speech's level per octave band, from frames spread over the input.
  const bands = octaveBandBins(PROFILE_BAND_CENTRES, fftSize, sampleRate, bins)
  const probe = thin(levels, SPEECH_BAND_FRAMES)
  const one = new Float64Array(bins)
  const bandLevels = bands.map(() => new Float64Array(probe.length))
  for (let j = 0; j < probe.length; j++) {
    spectrum(probe[j].f, one, 0, 1)
    bands.forEach((b, i) => {
      let acc = 0
      for (let k = b.lo; k <= b.hi; k++) acc += one[k]
      bandLevels[i][j] = acc
    })
  }
  const bandSum = (arr, b) => { let acc = 0; for (let k = b.lo; k <= b.hi; k++) acc += arr[k]; return acc }
  const dB = v => 10 * Math.log10(v + 1e-30)
  const bandReport = bands.map((b, i) => {
    const lv = bandLevels[i].sort()
    const speech = lv[Math.min(lv.length - 1, Math.floor(SPEECH_BAND_PERCENTILE * lv.length))]
    const noise = bandSum(profile, b)
    return { hz: b.centre, speechDb: dB(speech), noiseDb: dB(noise), gapDb: dB(speech) - dB(noise) }
  })
  let worst = null
  for (const r of bandReport) {
    if (!SPEECH_BAND_CENTRES.includes(r.hz)) continue
    if (!worst || r.gapDb < worst.gapDb) worst = r
  }
  // Mean over median, per bin of the speech bands, as a median across those bins.
  const excess = []
  for (const b of bands) {
    if (!SPEECH_BAND_CENTRES.includes(b.centre)) continue
    for (let k = b.lo; k <= b.hi; k++) excess.push(dB(meanSpec[k]) - dB(profile[k]))
  }
  const excessArr = Float64Array.from(excess)
  const excessDb = excessArr.length ? medianOf(excessArr, excessArr.length) : 0

  return {
    ok: true,
    profile,
    frames: chosen.length,
    noiseDb,
    speechDb,
    gapDb: speechDb - noiseDb,
    bands: bandReport,
    worstGapDb: worst ? worst.gapDb : Infinity,
    worstGapHz: worst ? worst.hz : null,
    excessDb,
    // AUTO found no steady noise and fell back to the quietest share of frames.
    fallback,
    // Which frames were heard as noise, for the panel's timeline: chosen[] in
    // frame order, as frame indices (hop `hopSize`, `fftSize` long).
    ...(withFrames ? { chosenFrames: Int32Array.from(chosen, c => c.f), frameCount, cutDb } : {}),
  }
}

// ── Is the learned profile to be trusted? (the panel's warning) ──────────────

/**
 * Under this gap between the speech level and the learned noise, the "pauses"
 * the auto profile found probably held voice too — say so rather than let the
 * user wonder why the voice got thinner. Reasoned, not measured.
 */
export const PROFILE_GAP_WARN_DB = 12

/**
 * AUTO: under this gap between the speech's level and the profile in any
 * speech band (250 Hz–4 kHz, learnNoiseProfile's `worstGapDb`), the noise sits
 * close enough to the voice there that reducing it costs voice. Reasoned, like
 * the overall check; clean test files read 21–24 dB.
 */
export const PROFILE_BAND_GAP_WARN_DB = 12

/**
 * Over this, the frames the profile came from were not steady noise: their
 * mean sits this far above their median (`excessDb`) — speech, or a noise that
 * changes level, got in. Measured on the marketing samples (December 2026):
 * clean −0.0 to 0.3 dB; the same files with their pauses cut out 6.9–12 dB;
 * the AC switching on mid-take 6.4.
 */
export const PROFILE_EXCESS_WARN_DB = 4

/**
 * Why a learned profile is suspect, or null. `info` is the stored profile's.
 * 'unsteady': AUTO found no steady stretch anywhere (it fell back to the
 * quietest frames) AND they read as more than steady noise (excessDb past
 * PROFILE_EXCESS_WARN_DB) — the pauses hold echo tails or speech, so the fix is
 * a different source, not a cleaner pause (owner, December 2026: 'mixed' said
 * speech got in on a file whose pauses were all decaying echo).
 * 'mixed': the frames held more than steady noise (both sources). 'close' /
 * 'gap': the noise is near the voice in a band / overall — AUTO only: a
 * selection is room tone by the user's word, and its own frames are no measure
 * of the speech.
 */
export function profileWarning(info) {
  if (!info) return null
  // AUTO found no steady stretch anywhere and took the quietest frames, AND
  // those frames measure as more than steady noise. A fallback alone is no
  // fault (owner, December 2026): narration whose pauses are short or uneven
  // (the Viking read, the drum loop, the owner's help-shots clip) fails the
  // 0.3 s steady test yet its quietest frames make a clean profile (excess
  // 0.4–1.5 dB) — the rule the live app used — and it warned anyway.
  if (info.source === 'auto' && info.fallback && info.excessDb > PROFILE_EXCESS_WARN_DB) return 'unsteady'
  if (info.excessDb > PROFILE_EXCESS_WARN_DB) return 'mixed'
  if (info.source !== 'auto') return null
  if (info.worstGapDb < PROFILE_BAND_GAP_WARN_DB) return 'close'
  if (info.gapDb < PROFILE_GAP_WARN_DB) return 'gap'
  return null
}

// ── Is a selection room tone? (checked BEFORE Learn) ─────────────────────────

/**
 * A selection whose loud columns come within this of the file's loud columns
 * holds speech (or another sound as loud as it): learning from it would take
 * voice out with the noise. Peak against peak, the 95th percentile of each
 * side so one click does not count. Reasoned: room tone sits 30–50 dB under a
 * voice's peaks, a word 0–6 dB.
 */
export const SELECTION_SPEECH_GAP_DB = 12

/** Past this a selection is long for room tone (a second or two is enough). */
export const SELECTION_LONG_S = 5

const pctDb = (cols, q) => {
  const db = []
  for (const v of cols) if (v > 1e-7) db.push(20 * Math.log10(v))
  if (!db.length) return null
  db.sort((a, b) => a - b)
  return db[Math.min(db.length - 1, Math.floor(q * db.length))]
}

/**
 * What the panel should say about a selection before it is learned from, or
 * null: 'speech' (its loud parts reach the file's — `gapDb` how far under) or
 * 'long' (over SELECTION_LONG_S, `seconds`). `selPeaks` / `filePeaks` are
 * |sample| peaks per column (renderer's peakColumns) over the selection and the
 * whole file. Speech wins over length.
 */
export function selectionCheck(selPeaks, filePeaks, seconds) {
  const sel = selPeaks ? pctDb(selPeaks, 0.95) : null
  const file = filePeaks ? pctDb(filePeaks, 0.9) : null
  if (sel != null && file != null && sel > file - SELECTION_SPEECH_GAP_DB) {
    return { kind: 'speech', gapDb: file - sel, seconds }
  }
  if (seconds > SELECTION_LONG_S) return { kind: 'long', seconds }
  return null
}

// ── Where the noise was heard (the panel's strip) ──────────────────────────

/**
 * Where on the timeline the noise was heard, for Spectral Denoise's strip: the
 * share (0–1) of each of `columns` equal slices of [start, end) that the
 * learned frames cover. Frames are indices into the joined spans (each span's
 * samples follow the last's); each covers the hop round its centre, so on a
 * fine grid (columns shorter than a hop) consecutive frames still mark every
 * column between them and a pause reads as one run.
 */
export function noiseFrameColumns(frames, spans, spanLengths, start, end, sampleRate, columns,
  { fftSize = DENOISE_FFT_SIZE, hopSize = DENOISE_HOP_SIZE } = {}) {
  const out = new Float32Array(columns)
  const span = end - start
  if (!(span > 0)) return out
  const offsets = []
  let acc = 0
  for (const n of spanLengths) { offsets.push(acc); acc += n }
  const colS = span / columns
  const halfHopS = hopSize / sampleRate / 2
  let k = 0
  for (const f of frames) {
    const centre = f * hopSize + fftSize / 2
    while (k + 1 < offsets.length && centre >= offsets[k + 1]) k++
    const t = spans[k].start + (centre - offsets[k]) / sampleRate
    // The hop round the centre, shared out over the columns it overlaps.
    const a = t - halfHopS - start
    const z = t + halfHopS - start
    const c0 = Math.max(0, Math.floor(a / colS))
    const c1 = Math.min(columns - 1, Math.floor(z / colS))
    for (let c = c0; c <= c1; c++) {
      const cover = Math.min(z, (c + 1) * colS) - Math.max(a, c * colS)
      if (cover > 0) out[c] = Math.min(1, out[c] + cover / colS)
    }
  }
  return out
}

/**
 * Where to learn the noise THROUGH THE PLUGINS AHEAD of a chain slot: a few
 * stretches of the file holding the quietest steady frames an AUTO learn on
 * the raw file chose (`frames`, with the `spans` / `spanLengths` it read).
 * Rendering the whole file through the slots ahead to learn two seconds of
 * noise took minutes behind a heavy plugin; the pauses are where they were
 * before the plugins, so only the stretches round them are rendered.
 *
 * Greedy: the window holding the most chosen frames, then the next, until
 * `enoughFrames` are covered or `maxWindows` are taken. Each starts `leadS`
 * before its first frame and is `windowS` long (clamped to [start, end]), so
 * a region no longer than a window is one window: the whole region, as before.
 * Windows come back in time order and never overlap.
 *
 * @returns {{ start: number, end: number }[]}
 */
export function quietWindows(frames, spans, spanLengths, start, end, sampleRate, {
  windowS = 30, leadS = 1, maxWindows = 3, enoughFrames = Infinity,
  fftSize = DENOISE_FFT_SIZE, hopSize = DENOISE_HOP_SIZE,
} = {}) {
  if (!(end > start) || !frames?.length) return []
  if (end - start <= windowS) return [{ start, end }]
  const offsets = []
  let acc = 0
  for (const n of spanLengths) { offsets.push(acc); acc += n }
  const times = []
  let k = 0
  for (const f of [...frames].sort((x, y) => x - y)) {
    const centre = f * hopSize + fftSize / 2
    while (k + 1 < offsets.length && centre >= offsets[k + 1]) k++
    times.push(spans[k].start + (centre - offsets[k]) / sampleRate)
  }
  times.sort((x, y) => x - y)
  const place = (t) => {
    const a = Math.min(Math.max(start, t - leadS), end - windowS)
    return { start: a, end: a + windowS }
  }
  const windows = []
  let left = times
  let covered = 0
  while (left.length && windows.length < maxWindows && covered < enoughFrames) {
    let best = null
    let bestCount = 0
    for (const t of left) {
      const w = place(t)
      const count = left.filter(x => x >= w.start && x < w.end).length
      if (count > bestCount) { bestCount = count; best = w }
    }
    if (!best) break
    // Kept clear of the windows already taken.
    for (const w of windows) {
      if (best.start < w.end && best.end > w.start) {
        if (best.start < w.start) best = { start: best.start, end: w.start }
        else best = { start: w.end, end: best.end }
      }
    }
    if (!(best.end > best.start)) break
    const inside = left.filter(t => t >= best.start && t < best.end).length
    if (!inside) break
    windows.push(best)
    covered += inside
    left = left.filter(t => !(t >= best.start && t < best.end))
  }
  return windows.sort((x, y) => x.start - y.start)
}

/**
 * A power value from the kernel's spectrum as a sine-equivalent level, dBFS:
 * a full-scale sine's peak bin reads 0. For display only.
 */
export function binPowerToDb(power, fftSize = DENOISE_FFT_SIZE) {
  const half = fftSize / 4 // Σ hann / 2 = N/4
  return 10 * Math.log10(power / (half * half) + 1e-30)
}

// ── Display bands ───────────────────────────────────────────────────────────

export const DENOISE_DISPLAY_BANDS = 72
export const DENOISE_DISPLAY_MIN_HZ = 40

/**
 * bin → display band (log spaced, 40 Hz to Nyquist), −1 for bins below the
 * first band. Shared by the kernel (live spectra) and the panel (the profile),
 * so the two curves are drawn on one grid.
 */
export function displayBandMap(sampleRate, fftSize = DENOISE_FFT_SIZE, bands = DENOISE_DISPLAY_BANDS) {
  const bins = rfftBinCount(fftSize)
  const map = new Int16Array(bins)
  const lo = Math.log(DENOISE_DISPLAY_MIN_HZ)
  const hi = Math.log(sampleRate / 2)
  for (let k = 0; k < bins; k++) {
    const hz = (k * sampleRate) / fftSize
    if (hz < DENOISE_DISPLAY_MIN_HZ) { map[k] = -1; continue }
    map[k] = Math.min(bands - 1, Math.floor(((Math.log(hz) - lo) / (hi - lo)) * bands))
  }
  return map
}

/** Mean of `power` per display band, in dB (binPowerToDb). Empty bands borrow a neighbour. */
export function powerToBandsDb(power, map, out, fftSize = DENOISE_FFT_SIZE) {
  const bands = out.length
  const sum = new Float64Array(bands)
  const count = new Uint16Array(bands)
  for (let k = 0; k < map.length; k++) {
    const b = map[k]
    if (b < 0) continue
    sum[b] += power[k]
    count[b]++
  }
  let last = -120
  for (let b = 0; b < bands; b++) {
    if (count[b] > 0) last = binPowerToDb(sum[b] / count[b], fftSize)
    out[b] = last
  }
  return out
}

// ── Adaptive noise tracking ─────────────────────────────────────────────────

/**
 * Per-bin noise power tracker for ADAPTIVE mode — MCRA-2 (Rangachari &
 * Loizou, 2006), with Doblinger's continuous minimum tracking:
 *
 *   S   = |Y|² smoothed over ±1 bin, then in time (η)
 *   Smin follows S down at once and up slowly (γ, β)
 *   I   = S / Smin > δ(f)            speech present in this bin, this frame
 *   p   = αp·p + (1 − αp)·I          smoothed speech-presence probability
 *   N   = αs·N + (1 − αs)·|Y|²,  αs = αd + (1 − αd)·p
 *
 * N is a recursive AVERAGE of |Y|² over frames judged noise-only, so on steady
 * noise it converges on the same mean power a learned profile measures — the
 * minimum only gates the update, it is never the estimate. The constants are
 * the paper's (8 kHz, 10 ms frames) but for αd; at a 512-sample hop the frame
 * is 11.6 ms at 44.1 kHz, close enough that they carry over (pinned by the
 * tests rather than assumed).
 *
 * ⚠ A SOUND HELD LONGER THAN ~4 s IN ONE BIN BECOMES NOISE: the minimum rises
 * under it (γ) until it no longer reads as present. Speech never holds a pitch
 * that long; singing and music can.
 *
 * `seed(profile)` starts N (and the minimum) from a learned profile, so a
 * render does not spend its first seconds under-reducing.
 */
export const TRACKER = {
  eta: 0.7, // power smoothing in time
  gamma: 0.998, // minimum: rise rate
  beta: 0.96, // minimum: look-back
  alphaP: 0.2, // speech-presence smoothing
  // Noise update when speech is absent. The paper's 0.85 leaves each bin's
  // estimate wobbling 1.8 dB (std across bins, steady white noise) — the
  // twinkle adaptive mode pays for; 0.95 takes it to 1.3 and still follows a
  // 10 dB rise to within 1 dB in 2 s (0.85: 0.8 dB). Measured, synthetic.
  alphaD: 0.95,
  deltaLowHz: 1000, // δ = 2 (3 dB) below, 2 to 3 kHz, 5 (7 dB) above
  deltaHighHz: 3000,
  /**
   * How the minimum is found (December 2026):
   *   'continuous' — Doblinger's (MCRA-2, as first built). It rises by a share
   *     of every rise in level, so over a phrase of syllable onsets it climbed
   *     INTO the speech, which then read as "absent" and was averaged in: on a
   *     narration clip with −60 dBFS noise it read 15–19 dB high (median per
   *     bin), and +5 / +11 / +17 dB at the end of 1 / 1.5 / 3 s of unbroken
   *     synthetic syllables.
   *   'sliding' — the minimum over exactly the last `windowS`, kept as
   *     sub-windows of `subS` (Martin's minimum statistics; Cohen's MCRA keeps
   *     two buffers and gets L of protection for up to 2L of lag). Nothing
   *     inside a phrase shorter than the window can raise it, and a real rise
   *     in the noise is followed once the window has passed — protection and
   *     lag are both `windowS`. 2.5 s is the compromise, measured (December
   *     2026) on the four marketing clips against their known noise: per-bin
   *     median within ±0.5 dB everywhere; the end of a real 3 s phrase over
   *     −60 dBFS noise +1.2 dB (continuous +15); a 14 dB rise (an AC switching
   *     on) caught 2.5 s after it ends, a 10 dB step on white noise to within
   *     1 dB in 3.2 s (continuous 2.0). 2 s let that phrase's end leak (90th
   *     percentile +12.5 dB); 3 s took 3.5 s to catch the AC.
   * `deltaAll` overrides the per-band δ (2 / 2 / 5, MCRA-2's) when set: the
   * sliding minimum sits further under the mean than the continuous one, so it
   * takes MCRA's single 5 (7 dB).
   */
  minimum: 'sliding',
  windowS: 2.5,
  subS: 0.25,
  deltaAll: 5,
}

export class NoiseTracker {
  constructor(bins, sampleRate, fftSize = DENOISE_FFT_SIZE, constants = TRACKER) {
    this.bins = bins
    this.c = constants
    this.S = new Float64Array(bins)
    this.Sprev = new Float64Array(bins)
    this.Smin = new Float64Array(bins)
    this.p = new Float64Array(bins)
    this.noise = new Float64Array(bins)
    this.delta = new Float64Array(bins)
    this.smoothed = new Float64Array(bins)
    const hzPerBin = sampleRate / fftSize
    for (let k = 0; k < bins; k++) {
      const hz = k * hzPerBin
      this.delta[k] = constants.deltaAll ?? (hz < constants.deltaLowHz ? 2 : hz < constants.deltaHighHz ? 2 : 5)
    }
    this.sliding = constants.minimum === 'sliding'
    // The sliding minimum: Stmp is the running minimum of the current
    // sub-window; `subMins` holds the last U − 1 finished ones (ring, U per
    // bin); `ringMin` their minimum. Smin = min(ringMin, Stmp).
    const hop = fftSize / 4
    this.subFrames = Math.max(1, Math.round((constants.subS * sampleRate) / hop))
    this.subCount = Math.max(1, Math.round(constants.windowS / constants.subS) - 1)
    this.Stmp = new Float64Array(bins)
    this.ringMin = new Float64Array(bins)
    this.subMins = new Float64Array(bins * this.subCount)
    this.subIndex = 0
    this.frame = 0
    this.started = false
  }

  reset() {
    this.started = false
    this.p.fill(0)
  }

  /** Start from a learned profile (|X|² per bin) instead of from the first frame. */
  seed(profile) {
    if (!profile || profile.length !== this.bins) return
    for (let k = 0; k < this.bins; k++) {
      const v = Math.max(profile[k], 1e-20)
      this.noise[k] = v
      this.S[k] = v
      this.Sprev[k] = v
      this.Smin[k] = v
    }
    this._fillMinima(this.Smin)
    this.p.fill(0)
    this.started = true
  }

  /** One frame of |Y|² per bin. Returns the updated noise estimate (a live view). */
  update(power) {
    const { bins, c, S, Sprev, Smin, p, noise, delta, smoothed } = this
    for (let k = 0; k < bins; k++) {
      const a = power[k > 0 ? k - 1 : k]
      const b = power[k < bins - 1 ? k + 1 : k]
      smoothed[k] = 0.25 * a + 0.5 * power[k] + 0.25 * b
    }
    if (!this.started) {
      for (let k = 0; k < bins; k++) {
        const v = Math.max(smoothed[k], 1e-20)
        S[k] = v; Sprev[k] = v; Smin[k] = v; noise[k] = v
      }
      this._fillMinima(Smin)
      this.started = true
      return noise
    }
    const { eta, gamma, beta, alphaP, alphaD } = c
    const riseK = (1 - gamma) / (1 - beta)
    const { Stmp, ringMin, subMins, subCount } = this
    const subEnds = this.sliding && ++this.frame >= this.subFrames
    if (subEnds) this.frame = 0
    for (let k = 0; k < bins; k++) {
      Sprev[k] = S[k]
      const s = eta * S[k] + (1 - eta) * smoothed[k]
      S[k] = s
      if (this.sliding) {
        if (s < Stmp[k]) Stmp[k] = s
        if (subEnds) {
          // The finished sub-window replaces the oldest; the ring's minimum is
          // recomputed over the last U − 1 and a fresh sub-window starts.
          const base = k * subCount
          subMins[base + this.subIndex] = Stmp[k]
          let m = subMins[base]
          for (let j = 1; j < subCount; j++) if (subMins[base + j] < m) m = subMins[base + j]
          ringMin[k] = m
          Stmp[k] = s
        }
        Smin[k] = ringMin[k] < Stmp[k] ? ringMin[k] : Stmp[k]
      } else Smin[k] = Smin[k] < s
        ? gamma * Smin[k] + riseK * (s - beta * Sprev[k])
        : s
      if (Smin[k] < 1e-20) Smin[k] = 1e-20
      const present = s / Smin[k] > delta[k] ? 1 : 0
      p[k] = alphaP * p[k] + (1 - alphaP) * present
      // ⚠ GATED ON THIS FRAME'S DETECTION TOO, not on p alone: p lags a frame,
      // so with the paper's update the FIRST frame of a voiced onset leaked
      // 3 % of a sound 40 dB over the noise into N — measured +14 to +24 dB in
      // a held tone's harmonic bins, which then stayed (p ≈ 1 freezes N).
      const as = alphaD + (1 - alphaD) * (present ? 1 : p[k])
      noise[k] = Math.max(as * noise[k] + (1 - as) * power[k], 1e-20)
    }
    if (subEnds) this.subIndex = (this.subIndex + 1) % subCount
    return noise
  }

  /** Every minimum (current sub-window and the ring) set to `v` — a fresh start. */
  _fillMinima(v) {
    const { bins, subCount } = this
    for (let k = 0; k < bins; k++) {
      this.Stmp[k] = v[k]
      this.ringMin[k] = v[k]
      this.subMins.fill(v[k], k * subCount, (k + 1) * subCount)
    }
    this.subIndex = 0
    this.frame = 0
  }
}

/** Frame RMS (dBFS) equivalent of a per-bin power spectrum (Hann, rfft unscaled) — Parseval. */
export function powerToRmsDb(power, fftSize = DENOISE_FFT_SIZE) {
  let sum = 0
  const n = power.length
  for (let k = 0; k < n; k++) sum += (k === 0 || k === n - 1 ? 1 : 2) * power[k]
  // Σ|X|² over the full spectrum = N·Σ(x·w)², and Σw² = 3N/8 for a periodic Hann.
  return 10 * Math.log10(sum / (fftSize * (3 * fftSize) / 8) + 1e-30)
}
