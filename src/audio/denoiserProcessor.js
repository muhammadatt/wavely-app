/**
 * Spectral Denoise — worklet kernel (prototype, browser-only, no server).
 *
 * Per STFT frame (2048 / 512, dsp/stft.js), against a noise estimate N —
 * LEARNED (a profile from room tone, frozen) or ADAPTIVE (NoiseTracker, MCRA-2,
 * updated every frame and seeded from the profile when there is one); both in
 * dsp/spectralDenoise.js:
 *
 *   γ  = |X|² / (N · threshold)                     a posteriori SNR
 *   ξ  = α·Â²_prev/N' + (1−α)·max(γ−1, 0), ≥ ξmin   decision-directed a priori
 *        (ξmin follows Reduction: xiMinFor in dsp/spectralDenoise.js; past
 *        Reduction 20 the ML term is max(γ − β, 0), β from overSubtractionFor)
 *   G  = MMSE-LSA(ξ, γ)                              Ephraim–Malah 1985
 *   G  → smoothed across frequency and time, but only where a LOCAL SNR
 *        (±~350 Hz) says noise dominates                         Smoothing
 *   G' = floor + (1 − floor)·G                       Reduction (dB of floor)
 *
 * REVERB (reverbAmount > 0): the late tail is predicted per bin from the
 * input ~50 ms ago, decayed by the room's T60 (Lebart et al. 2001):
 *   λ_r(l) = amount · e^(−2Δ·Td) · S(l − Nd),  Δ = 3·ln10 / T60
 * and ADDED to N for the gain rule — noise and reverb are decided on together,
 * so the clip is not suppressed twice. 0 renders bit-identically.
 *
 * G' multiplies every channel's spectrum. On more than one channel the gain is
 * DECIDED on the channel mean, the same signal the profile is learned from, so
 * the image never moves (the Reso Tame kernel's linked-detection pattern).
 * LEARNED without a profile is a pure delay of `latencySamples`; ADAPTIVE
 * needs none. Everything after N is shared, so the two modes differ only in
 * where N comes from — and LEARNED is bit-identical to before ADAPTIVE existed.
 *
 * This file is BOTH a normal ES module and an AudioWorklet module (registers
 * 'denoiser-processor'); it imports ./dsp/, so its loader goes through
 * `?worker&url`.
 */

import { StftProcessor } from './dsp/stft.js'
import { rfftBinCount } from './dsp/fft.js'
import {
  DENOISE_FFT_SIZE, DENOISE_HOP_SIZE, DD_ALPHA, XI_MIN, lsaGain, xiMinFor, overSubtractionFor,
  DENOISE_DISPLAY_BANDS, displayBandMap, NoiseTracker, powerToRmsDb, SILENCE_FLOOR_DB,
} from './dsp/spectralDenoise.js'

export const DENOISER_LATENCY_SAMPLES = DENOISE_FFT_SIZE

/** Half-width of the local-SNR window that decides where smoothing acts: ±16 bins ≈ ±344 Hz at 44.1 kHz. */
const LOCAL_BINS = 16

/**
 * ADAPTIVE: a run of this many exact zeros is digital silence, not a quiet
 * recording — a 16-bit file's own noise hits 0 on single samples, never 32 in a
 * row. Frames still holding one are not tracked (see _decide).
 */
const ZERO_RUN_SAMPLES = 32

/**
 * Pre-roll the apply path renders ahead of the region: the decision-directed
 * estimate remembers ~1 / (1 − α) = 50 frames (0.6 s), and the time smoothing a
 * few more.
 */
export const DENOISER_PREROLL_S = 1

/**
 * ADAPTIVE mode's pre-roll: the tracker's sliding minimum spans 2.5 s and it
 * follows a 10 dB rise to within 1 dB in ~3.2 s (see TRACKER), so the render
 * starts 4 s ahead of the region —
 * clamped, as every pre-roll is, to the audio the timeline has.
 */
export const DENOISER_ADAPTIVE_PREROLL_S = 4

export const NOISE_MODES = ['learned', 'adaptive']

export function denoiserPreRollS(noiseMode) {
  return noiseMode === 'adaptive' ? DENOISER_ADAPTIVE_PREROLL_S : DENOISER_PREROLL_S
}

export const DENOISER_KERNEL_DEFAULTS = {
  profile: null, // Float32Array of |X|² per bin — the noise (LEARNED) or the tracker's seed (ADAPTIVE)
  noiseMode: 'learned', // 'learned' | 'adaptive'
  reductionDb: 12, // depth of the gain floor
  thresholdDb: 3, // the profile is scaled by this before the gain rule
  smoothing: 100, // 0–100 (100 since December 2026: lower cut in and out in DELTA)
  // 'floor' (ships): ξmin follows Reduction (xiMinFor), so Reduction past ~20 dB
  // cuts deeper. 'fixed': the old −25 dB ξmin, where 25 / 30 / 40 sounded alike.
  xiRule: 'floor',
  // 'oversub' (ships): past Reduction 20 the decision-directed ML term
  // subtracts more than the noise (overSubtractionFor), so the noise peaks
  // that cross the threshold are cut toward the floor too and Reduction sets
  // the depth at any Threshold. 'off' = the rule before December 2026; at
  // Reduction ≤ 20 the two are bit-identical.
  deepRule: 'oversub',
  // Late-reverb reduction (December 2026): 0 = off and bit-identical; 50 puts
  // the model's own estimate of the late tail beside the noise, 100 twice it.
  reverbAmount: 0,
  // The room's decay (T60, s): measured per file (dsp/roomDecay.js), this
  // until it is.
  reverbDecayS: 0.4,
  // The speech-aware weight (REVERB_WEIGHT_*), on the BENCH only (owner,
  // December 2026): the share of the tail kept where the sound is steady or
  // rising, and the fall (dB below the recent peak) at which all of it counts.
  reverbWeightMin: 0.1,
  reverbWeightHiDb: 9,
  // Where the predicted tail starts (s), on the BENCH only (Echo start):
  // rounded to whole hops, at least one. REVERB_LATE_S ships.
  reverbLateS: 0.05, // = REVERB_LATE_S (defined below)
}

/**
 * Where "late" starts: the reverb estimate is the input this many seconds ago,
 * decayed — about 50 ms, the usual early / late boundary, and at least one
 * whole frame back (2048 / 512: four hops), so a frame never predicts itself.
 */
export const REVERB_LATE_S = 0.05
/** The input power the estimate decays is smoothed a little across frames (Lebart's periodogram smoothing). */
const REVERB_PSD_SMOOTH = 0.3
// ROOM 100 = 3× the estimate (owner, December 2026), 50 = 1×.
const REVERB_AMOUNT_EXP = Math.log2(3)

/**
 * SPEECH-AWARE weighting (owner, December 2026): a late tail only exists where
 * the sound is DYING AWAY, so the predicted tail is weighted by how far each
 * bin's level (smoothed over ±REVERB_WEIGHT_BINS) has fallen from its peak
 * over the last REVERB_WEIGHT_FRAMES frames (~115 ms): REVERB_WEIGHT_MIN where
 * it is steady or rising (a held vowel, a soft consonant, quiet speech),
 * rising linearly to all of it at REVERB_WEIGHT_HI_DB down. Without it the
 * estimate — the input 50 ms back, × up to 4 at ROOM 100 — sat above any
 * steady sound and cut the voice's body: on the echo clip at ROOM 100 /
 * Reduction 30, loud speech lost 2.3 dB and quiet speech 4.3; weighted 0.5 and
 * 1.4 (the reference tool 0.9 / 1.2). The tail right after a word is cut less
 * (−4.1 vs −6.1 dB in its first 58 ms), and late tail UNDER continuing
 * speech is spared with the voice: on a synthetic 0.5 s room whose tail is as
 * loud as the direct sound, ROOM 50 takes 0.7 dB of late tail where it took
 * 10.7 (and 7.9 of the direct sound). Reasoned, tuned on one clip.
 */
const REVERB_WEIGHT_FRAMES = 10
const REVERB_WEIGHT_BINS = 6
const REVERB_WEIGHT_LO_DB = 3
const REVERB_WEIGHT_HI_DB = 9
const REVERB_WEIGHT_MIN = 0.1
/** The decay a stored or measured value is held to. */
export const REVERB_DECAY_RANGE_S = [0.15, 1.5]

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

/** A cell counts as voice 10 dB over the noise's mean power (exponential: P(noise) ≈ e^−10). */
export const VOICE_MARGIN = 10
/** …with a neighbouring bin at least this far over its own noise (4.8 dB). */
export const VOICE_NEIGHBOUR = 3

export class DenoiserKernel {
  constructor(sampleRate) {
    this.sampleRate = sampleRate
    this.fftSize = DENOISE_FFT_SIZE
    this.hopSize = DENOISE_HOP_SIZE
    this.binCount = rfftBinCount(this.fftSize)
    const bins = this.binCount

    this.params = { ...DENOISER_KERNEL_DEFAULTS }
    this.noise = null // Float64Array, N × threshold, or null (LEARNED with no profile)
    this.adaptive = false
    this.thresholdLin = 1
    this.tracker = new NoiseTracker(bins, sampleRate, this.fftSize)
    // Zero-run bookkeeping, in input samples. Starting "at a run" skips the
    // STFT's first frames, whose start is its own zero padding.
    this.zeroRun = 0
    this.sampleCount = 0
    this.lastZeroRunAt = 0
    this.seededWith = null // the profile the tracker was last seeded from
    this.floor = 1
    this.timeCoef = 0
    this.smoothAmount = 0
    this.noisePrefix = null
    this.halfWidth = new Uint8Array(bins)

    // Late-reverb estimate (REVERB): the smoothed input power of the last
    // `reverbLag` frames (a ring), this frame's estimate, and the noise + reverb
    // the gain rule decides against. Allocated on first use.
    this.reverbOn = false
    // Offline tally only (`reverbTally`): predict the tail at ECHO 0 so the
    // panel can show the whole echo available to cut, without applying it.
    this.reverbTrack = false
    this.reverbScale = 0
    this.reverbLag = Math.max(1, Math.round(REVERB_LATE_S * sampleRate / this.hopSize))
    this.reverbRing = null
    this.reverbHead = 0
    this.reverbPsd = null
    this.reverbLate = null
    this.reverbNoise = null
    this.reverbPrefix = null
    this.reverbBand = null
    this.reverbBandPrefix = null
    this.reverbPeaks = null
    this.reverbPeakHead = 0

    this.prevClean = new Float64Array(bins) // Â² of the last frame
    this.rawGain = new Float64Array(bins)
    this.smoothGain = new Float64Array(bins)
    this.gain = new Float64Array(bins).fill(1) // what is applied
    this.prefix = new Float64Array(bins + 1)
    this.delta = false

    this.stfts = []
    this.detStft = null
    this.detMix = null

    // Metering: power-weighted reduction and display spectra since the last read.
    this.bandMap = displayBandMap(sampleRate, this.fftSize)
    this.meterIn = new Float64Array(DENOISE_DISPLAY_BANDS)
    this.meterOut = new Float64Array(DENOISE_DISPLAY_BANDS)
    this.meterBandCount = new Uint16Array(DENOISE_DISPLAY_BANDS)
    for (let k = 0; k < bins; k++) if (this.bandMap[k] >= 0) this.meterBandCount[this.bandMap[k]]++
    this.meterP = 0
    this.meterGP = 0
    this.meterFrames = 0
    this.meterNoise = 0 // Σ tracked noise level, dBFS (ADAPTIVE only)
    this.meterNoiseFrames = 0
    this.meterNoiseBands = new Float64Array(DENOISE_DISPLAY_BANDS)

    // Voice-loss tally (denoiserVoiceLoss.js), offline only: null in the
    // worklet, so the live path does no extra work.
    this.voiceTally = null

    this._decideAndApply = (re, im, n) => { this._decide(re, im, n); this._apply(re, im, n) }
    this._decideOnly = (re, im, n) => this._decide(re, im, n)
    this._applyOnly = (re, im, n) => this._apply(re, im, n)

    this.setParams({})
  }

  get latencySamples() {
    return this.fftSize
  }

  setParams(partial) {
    const p = { ...this.params, ...partial }
    this.params = p

    const prof = p.profile && p.profile.length === this.binCount ? p.profile : null
    const t = 10 ** (clamp(p.thresholdDb, -12, 24) / 10)
    this.thresholdLin = t
    const wasAdaptive = this.adaptive
    this.adaptive = p.noiseMode === 'adaptive'
    if (this.adaptive) {
      // Seed from a profile when one arrives or the mode is entered; otherwise
      // keep tracking — a knob move must not throw away what was tracked.
      if (prof && (prof !== this.seededWith || !wasAdaptive)) {
        this.tracker.seed(prof)
        this.seededWith = prof
      } else if (!wasAdaptive) {
        this.tracker.reset()
        this.seededWith = null
      } else if (!prof) {
        // The seed was taken away: keep tracking, but a reset() must not bring
        // the old seed back.
        this.seededWith = null
      }
      if (!this.noise) this.noise = new Float64Array(this.binCount)
      if (!this.tracker.started) {
        // Nothing to go on until the first frame: pass through, as LEARNED
        // without a profile does.
        this.noise = null
        this.gain.fill(1)
      } else {
        const base = this.tracker.noise
        for (let k = 0; k < this.binCount; k++) this.noise[k] = Math.max(base[k] * t, 1e-20)
      }
    } else if (prof) {
      if (!this.noise) this.noise = new Float64Array(this.binCount)
      for (let k = 0; k < this.binCount; k++) this.noise[k] = Math.max(prof[k] * t, 1e-20)
    } else {
      this.noise = null
      this.gain.fill(1)
    }
    this.floor = 10 ** (-clamp(p.reductionDb, 0, 60) / 20)
    this.xiMin = p.xiRule === 'fixed' ? XI_MIN : xiMinFor(this.floor, t)
    this.beta = p.deepRule === 'off' ? 1 : overSubtractionFor(clamp(p.reductionDb, 0, 60))

    // REVERB: the power the late tail keeps after `reverbLag` hops at this
    // decay, scaled by (amount / 50)^log2(3): 50 = the model's estimate (1×),
    // 100 = 3×, 25 = ⅓× (owner, December 2026: 4× ate too much of the voice;
    // squared, 100 was 4×; linear before that, 100 was 2×).
    const amount = clamp(+p.reverbAmount || 0, 0, 100)
    // ECHO 0 with `reverbTally` (offline only, never the worklet): the tail is
    // predicted at the estimate and tallied, but the gain never hears it.
    const tallyOnly = amount === 0 && !!p.reverbTally
    const predict = tallyOnly ? 50 : amount
    const decayS = clamp(+p.reverbDecayS || DENOISER_KERNEL_DEFAULTS.reverbDecayS, ...REVERB_DECAY_RANGE_S)
    // Echo start (bench): a different lag needs a ring of its own length.
    const lateS = Number.isFinite(+p.reverbLateS) ? clamp(+p.reverbLateS, 0, 0.2) : REVERB_LATE_S
    const lag = Math.max(1, Math.round(lateS * this.sampleRate / this.hopSize))
    if (lag !== this.reverbLag) {
      this.reverbLag = lag
      if (this.reverbRing) {
        this.reverbRing = Array.from({ length: lag + 1 }, () => new Float64Array(this.binCount))
        // The whole history starts again: a smoothed PSD and peaks carried
        // over from the old lag would predict from a ring of zeros.
        this._resetReverb()
      }
    }
    const lagS = (this.reverbLag * this.hopSize) / this.sampleRate
    this.reverbScale = (predict / 50) ** REVERB_AMOUNT_EXP * 10 ** (-6 * lagS / decayS)
    // The offline tally classifies cells against the tail at the ESTIMATE
    // (amount 50, 1×), not the scaled one: scaled, more ROOM took louder cells
    // into "room" and fewer into "voice", so each setting averaged a different
    // set and the ROOM area rose with the fader instead of sinking.
    this.reverbClassify = predict > 0 ? (50 / predict) ** REVERB_AMOUNT_EXP : 0
    if (predict > 0 && !this.reverbRing) {
      this.reverbRing = Array.from({ length: this.reverbLag + 1 }, () => new Float64Array(this.binCount))
      this.reverbPsd = new Float64Array(this.binCount)
      this.reverbLate = new Float64Array(this.binCount)
      this.reverbNoise = new Float64Array(this.binCount)
      this.reverbPrefix = new Float64Array(this.binCount + 1)
      this.reverbBand = new Float64Array(this.binCount)
      this.reverbBandPrefix = new Float64Array(this.binCount + 1)
      this.reverbPeaks = Array.from({ length: REVERB_WEIGHT_FRAMES }, () => new Float64Array(this.binCount))
      this.reverbPeakHead = 0
    }
    // Turned on mid-stream, it starts from an empty history rather than one
    // left over from an earlier run.
    if (predict > 0 && !this.reverbTrack) this._resetReverb()
    this.reverbOn = amount > 0
    this.reverbTrack = predict > 0
    // Speech-aware weight (the bench's Room floor / Room fall; the shipping
    // REVERB_WEIGHT_MIN / _HI_DB otherwise). Fall is held above the 3 dB start.
    const wMin = +p.reverbWeightMin
    this.reverbWeightMin = Number.isFinite(wMin) ? clamp(wMin, 0, 1) : REVERB_WEIGHT_MIN
    const hiDb = +p.reverbWeightHiDb
    this.reverbWeightHiDb = Number.isFinite(hiDb) ? clamp(hiDb, REVERB_WEIGHT_LO_DB + 0.5, 40) : REVERB_WEIGHT_HI_DB

    // Smoothing: across frequency, a box of ±h bins that widens above 1 / 4 kHz
    // (where musical noise lives and the ear resolves least); across time, a
    // one-pole on the gain at the frame rate. Both are faded out where the
    // voice is (see _decide): a gain box wider than the harmonic spacing (6.5
    // bins at 140 Hz) fills the valleys between harmonics with noise and
    // shaves the peaks — measured on a synthetic voice, smoothing applied
    // everywhere took the in-phrase error from −8.1 to −0.6 dB.
    const s = clamp(p.smoothing, 0, 100) / 100
    this.smoothAmount = s
    this.timeCoef = 0.7
    const hzPerBin = this.sampleRate / this.fftSize
    for (let k = 0; k < this.binCount; k++) {
      const hz = k * hzPerBin
      this.halfWidth[k] = hz < 1000 ? 2 : hz < 4000 ? 4 : 8
    }
    if (this.noise) this._noisePrefix()
  }

  _noisePrefix() {
    const np = this.noisePrefix && this.noisePrefix.length === this.binCount + 1
      ? this.noisePrefix : (this.noisePrefix = new Float64Array(this.binCount + 1))
    np[0] = 0
    for (let k = 0; k < this.binCount; k++) np[k + 1] = np[k] + this.noise[k]
  }

  /** DELTA monitor: hear only what is removed. Never a param (see effects/denoiser.js). */
  setDelta(on) {
    this.delta = !!on
  }

  reset() {
    for (const s of this.stfts) s.reset()
    this.detStft?.reset()
    this.lastZeroRunAt = this.sampleCount // the STFT starts from zeros again
    this.zeroRun = 0
    this.prevClean.fill(0)
    this.smoothGain.fill(0)
    this.gain.fill(1)
    this._resetReverb()
    if (this.adaptive) {
      if (this.seededWith) this.tracker.seed(this.seededWith)
      else { this.tracker.reset(); this.noise = null }
    }
  }

  _resetReverb() {
    if (!this.reverbRing) return
    for (const r of this.reverbRing) r.fill(0)
    this.reverbPsd.fill(0)
    this.reverbHead = 0
    for (const r of this.reverbPeaks) r.fill(0)
    this.reverbPeakHead = 0
  }

  /**
   * REVERB: push this frame's smoothed power into the ring and predict this
   * frame's late tail from the one `reverbLag` frames back. Runs on EVERY
   * frame, so the history is whole when the noise estimate arrives.
   */
  _reverbFrame(P, bins) {
    const { reverbPsd: S, reverbRing: ring, reverbLate: late, reverbScale: scale } = this
    const a = REVERB_PSD_SMOOTH
    for (let k = 0; k < bins; k++) S[k] = a * S[k] + (1 - a) * P[k]
    ring[this.reverbHead].set(S)
    this.reverbHead = (this.reverbHead + 1) % ring.length
    const old = ring[this.reverbHead] // the oldest: `reverbLag` frames back

    // Speech-aware weight: how far this bin's band level has fallen from its
    // recent peak (see REVERB_WEIGHT_*).
    const band = this.reverbBand
    const bp = this.reverbBandPrefix
    bp[0] = 0
    for (let k = 0; k < bins; k++) bp[k + 1] = bp[k] + S[k]
    const h = REVERB_WEIGHT_BINS
    for (let k = 0; k < bins; k++) {
      const lo = k - h < 0 ? 0 : k - h
      const hi = k + h >= bins ? bins - 1 : k + h
      band[k] = (bp[hi + 1] - bp[lo]) / (hi - lo + 1)
    }
    const peaks = this.reverbPeaks
    peaks[this.reverbPeakHead].set(band)
    this.reverbPeakHead = (this.reverbPeakHead + 1) % peaks.length
    const loRatio = 10 ** (REVERB_WEIGHT_LO_DB / 10)
    const hiDb = this.reverbWeightHiDb
    const span = hiDb - REVERB_WEIGHT_LO_DB
    const wMin = this.reverbWeightMin
    for (let k = 0; k < bins; k++) {
      let peak = 0
      for (let i = 0; i < peaks.length; i++) if (peaks[i][k] > peak) peak = peaks[i][k]
      let w = wMin
      const b = band[k]
      if (peak > b * loRatio) {
        const fallDb = b > 0 ? 10 * Math.log10(peak / b) : Infinity
        const t = fallDb >= hiDb ? 1 : (fallDb - REVERB_WEIGHT_LO_DB) / span
        w = wMin + (1 - wMin) * t
      }
      late[k] = scale * w * old[k]
    }
  }

  /** Compute this frame's gain from the detection spectrum. */
  _decide(re, im, bins) {
    // Display/meter input spectrum, gain or no gain.
    const P = this.rawGain // reused as scratch for |X|² before the gain pass
    for (let k = 0; k < bins; k++) P[k] = re[k] * re[k] + im[k] * im[k]
    if (this.reverbTrack) this._reverbFrame(P, bins)

    let noise = this.noise
    if (this.adaptive) {
      // Track on THIS frame's power, then decide against the updated estimate.
      // ⚠ NOT ON DIGITAL SILENCE: a stopped transport feeds the worklet zeros,
      // and tracked through them the estimate fell to the floor (−61 dBFS read
      // idle in the browser), so every Play started under-reducing for the
      // seconds the minimum takes to climb back. Silence segments in the file
      // are skipped for the same reason — the learned profile skips them too.
      // ⚠ NOR ON A FRAME THAT STILL HOLDS A RUN OF ZEROS: the frames where
      // the signal starts or stops are part silence, read quiet without being
      // silent, and drag the minimum down — under the windowed minimum for up
      // to two windows (16 dB low for 3 s at the start of a clip, measured).
      const partSilent = this.sampleCount - this.lastZeroRunAt < this.fftSize + this.hopSize
      if (!partSilent && powerToRmsDb(P, this.fftSize) > SILENCE_FLOOR_DB) this.tracker.update(P)
      if (!this.tracker.started) {
        this._meter(P)
        return
      }
      const base = this.tracker.noise
      if (!noise) noise = this.noise = new Float64Array(bins)
      const t = this.thresholdLin
      for (let k = 0; k < bins; k++) noise[k] = Math.max(base[k] * t, 1e-20)
      this._noisePrefix()
      this.meterNoise += powerToRmsDb(base, this.fftSize) // averaged in readMeter
      this.meterNoiseFrames++
      const nb = this.meterNoiseBands
      const map = this.bandMap
      for (let k = 0; k < bins; k++) if (map[k] >= 0) nb[map[k]] += noise[k]
    }

    if (!noise) {
      this._meter(P)
      return
    }

    const { prevClean, smoothGain, gain, prefix, halfWidth, floor, timeCoef, xiMin, beta } = this
    // The gain rule decides against the noise alone, or with REVERB the noise
    // plus this frame's predicted late tail (not scaled by Threshold, which is
    // a statement about the noise).
    let noisePrefix = this.noisePrefix
    const baseNoise = noise
    if (this.reverbOn) {
      const mixed = this.reverbNoise
      const late = this.reverbLate
      const mp = this.reverbPrefix
      mp[0] = 0
      for (let k = 0; k < bins; k++) {
        mixed[k] = noise[k] + late[k]
        mp[k + 1] = mp[k] + mixed[k]
      }
      noise = mixed
      noisePrefix = mp
    }
    const amount = this.smoothAmount
    const powers = this._powers || (this._powers = new Float64Array(bins))
    const powerPrefix = this._powerPrefix || (this._powerPrefix = new Float64Array(bins + 1))
    powers.set(P)
    powerPrefix[0] = 0
    for (let k = 0; k < bins; k++) powerPrefix[k + 1] = powerPrefix[k] + powers[k]

    // 1. MMSE-LSA per bin, decision-directed a priori SNR.
    for (let k = 0; k < bins; k++) {
      const n = noise[k]
      const gamma = powers[k] / n
      let xi = DD_ALPHA * (prevClean[k] / n) + (1 - DD_ALPHA) * Math.max(gamma - beta, 0)
      if (xi < xiMin) xi = xiMin
      const g = lsaGain(xi, gamma)
      P[k] = g
      prevClean[k] = g * g * powers[k]
    }

    // 2. Smoothing, weighted by how noise-dominated the neighbourhood is.
    prefix[0] = 0
    for (let k = 0; k < bins; k++) prefix[k + 1] = prefix[k] + P[k]
    for (let k = 0; k < bins; k++) {
      const g = P[k]
      let w = 0
      if (amount > 0) {
        // Local SNR over ±LOCAL_BINS: 2 dB or less → all noise (w = amount),
        // 10 dB or more → voice (w = 0), linear in dB between.
        const lo = k - LOCAL_BINS < 0 ? 0 : k - LOCAL_BINS
        const hi = k + LOCAL_BINS >= bins ? bins - 1 : k + LOCAL_BINS
        const snr = (powerPrefix[hi + 1] - powerPrefix[lo]) / (noisePrefix[hi + 1] - noisePrefix[lo])
        const snrDb = 10 * Math.log10(snr + 1e-30)
        const presence = snrDb <= 2 ? 0 : snrDb >= 10 ? 1 : (snrDb - 2) / 8
        w = amount * (1 - presence)
      }
      let target = g
      if (w > 0) {
        const h = halfWidth[k]
        const lo = k - h < 0 ? 0 : k - h
        const hi = k + h >= bins ? bins - 1 : k + h
        const box = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1)
        target = w * box + (1 - w) * g
      }
      // Time: the one-pole holds a pop-up bin down for a few frames in noise,
      // and lets go at once where the voice is (w = 0).
      const c = timeCoef * w
      const sm = c * smoothGain[k] + (1 - c) * target
      smoothGain[k] = sm
      gain[k] = floor + (1 - floor) * sm
    }

    // Voice = well over the noise AND the predicted tail, so a reverb tail cut
    // away is not counted as voice lost.
    if (this.voiceTally) this._tallyVoice(powers, baseNoise, this.reverbTrack ? this.reverbLate : null)
    this._meter(powers)
  }

  /**
   * Where this frame's sound stands well above the noise (VOICE_MARGIN over
   * the noise MEAN, before Sensitivity — a cell a steady noise reaches with
   * probability ~e^−10), count it as voice and add up its cut in dB, per
   * display band. With REVERB, ROOM and VOICE are told apart by the tail at
   * the model's estimate (reverbClassify), never ROOM's scaled one.
   */
  _tallyVoice(powers, noise, late = null) {
    const t = this.voiceTally
    if (t.skip > 0) { t.skip--; return }
    const { gain, bandMap } = this
    const inv = 1 / this.thresholdLin
    // Cells are told apart by the tail at the ESTIMATE, whatever ROOM is set
    // to (see reverbClassify), so the populations hold still and only the
    // gains move as ROOM moves.
    if (late) {
      const ref = t.refLate ??= new Float64Array(late.length)
      const c = this.reverbClassify
      for (let k = 0; k < late.length; k++) ref[k] = late[k] * c
      late = ref
    }
    // VOICE hears the tail only while ECHO is on. At ECHO 0 the tail is
    // predicted for the ROOM tally alone (`reverbTally`): the noise cut takes
    // the tail with everything else, and VOICE reads as it did with no tail.
    const vlate = this.reverbOn ? late : null
    for (let k = 0; k < powers.length; k++) {
      const b = bandMap[k]
      if (b < 0) continue
      t.cells++
      const p = powers[k]
      // ROOM: a cell the predicted tail owns (at least the noise's mean, and
      // under it + the noise by VOICE_MARGIN) — its energy before and after
      // (power-weighted: the tail is heard as energy, not a count of cells).
      // The same cells at every ECHO setting, ECHO 0 included.
      if (late && late[k] >= noise[k] * inv && p <= (noise[k] * inv + late[k]) * VOICE_MARGIN) {
        const gp = gain[k] * gain[k] * p
        t.roomIn += p
        t.roomOut += gp
        if (t.roomCellsB) {
          t.roomCellsB[b]++
          t.roomInB[b] += p
          t.roomOutB[b] += gp
        }
      }
      const base = noise[k] * inv + (vlate ? vlate[k] : 0)
      if (p <= base * VOICE_MARGIN) continue
      // And a neighbour over VOICE_NEIGHBOUR: a partial or a fricative
      // spreads over bins (Hann's main lobe), a noise outlier stands alone —
      // alone, ~30 of them in 10 s of pure noise read as a 14 dB "cut".
      const lo = k > 0 ? powers[k - 1] / (noise[k - 1] * inv + (vlate ? vlate[k - 1] : 0)) : 0
      const hi = k + 1 < powers.length ? powers[k + 1] / (noise[k + 1] * inv + (vlate ? vlate[k + 1] : 0)) : 0
      if (lo <= VOICE_NEIGHBOUR && hi <= VOICE_NEIGHBOUR) continue
      // Each voice cell counts once, as its cut in dB: power weighting let
      // the loud vowels (gain 1) hide every quiet detail cut away.
      const g = gain[k]
      t.in[b] += 1
      t.out[b] += g < 1 ? -20 * Math.log10(g) : 0
    }
  }

  _meter(powers) {
    const { gain, bandMap, meterIn, meterOut } = this
    for (let k = 0; k < powers.length; k++) {
      const p = powers[k]
      const gp = gain[k] * gain[k] * p
      this.meterP += p
      this.meterGP += gp
      const b = bandMap[k]
      if (b >= 0) {
        meterIn[b] += p
        meterOut[b] += gp
      }
    }
    this.meterFrames++
  }

  _apply(re, im, bins) {
    const gain = this.gain
    if (this.delta) {
      for (let k = 0; k < bins; k++) {
        const g = 1 - gain[k]
        re[k] *= g
        im[k] *= g
      }
    } else if (this.noise) {
      for (let k = 0; k < bins; k++) {
        re[k] *= gain[k]
        im[k] *= gain[k]
      }
    }
  }

  _ensureChannels(nOut, nIn) {
    // ⚠ A channel or detector that appears mid-stream (the worklet starts mono
    // and turns stereo at the first Play) joins channel 0's clock: one gain is
    // decided per frame and every channel applies it, so their frames must
    // fall on the same samples.
    while (this.stfts.length < nOut) {
      const s = new StftProcessor({ fftSize: this.fftSize, hopSize: this.hopSize })
      if (this.stfts.length) s.alignTo(this.stfts[0])
      this.stfts.push(s)
    }
    if (nIn > 1 && !this.detStft) {
      this.detStft = new StftProcessor({ fftSize: this.fftSize, hopSize: this.hopSize })
      this.detStft.alignTo(this.stfts[0])
      this.detMix = new Float64Array(this.hopSize)
    }
  }

  /**
   * Process one block. Walked in pieces of at most one hop so a single frame
   * boundary falls in each piece — the gain decided there is the one every
   * channel applies (see ResonanceKernel.process).
   */
  process(inputChannels, outputChannels, n) {
    const nIn = inputChannels.length
    const nOut = outputChannels.length
    if (nIn === 0 || n === 0) {
      for (let ch = 0; ch < nOut; ch++) outputChannels[ch].fill(0, 0, n)
      return
    }
    this._ensureChannels(nOut, nIn)

    let off = 0
    while (off < n) {
      const len = Math.min(this.hopSize, n - off)
      // Runs of exact digital zeros (a stopped transport, a silence segment,
      // the STFT's own start): noted before the frame they end up in is decided.
      for (let i = 0; i < len; i++) {
        let zero = true
        for (let ch = 0; ch < nIn && zero; ch++) if (inputChannels[ch][off + i] !== 0) zero = false
        this.zeroRun = zero ? this.zeroRun + 1 : 0
        this.sampleCount++
        if (this.zeroRun >= ZERO_RUN_SAMPLES) this.lastZeroRunAt = this.sampleCount
      }
      if (this.detStft) {
        const mix = this.detMix
        const scale = 1 / nIn
        for (let i = 0; i < len; i++) {
          let acc = 0
          for (let ch = 0; ch < nIn; ch++) acc += inputChannels[ch][off + i]
          mix[i] = acc * scale
        }
        this.detStft.analyze(mix, len, this._decideOnly)
      }
      // ⚠ EVERY CHANNEL ADVANCES, even one this block does not carry (Web
      // Audio hands a worklet mono while the transport is stopped): a channel
      // left behind came back on another hop phase and played its stale frames.
      // Its output goes to scratch.
      for (let ch = 0; ch < this.stfts.length; ch++) {
        const src = inputChannels[ch < nIn ? ch : nIn - 1]
        let dst
        if (ch < nOut) dst = outputChannels[ch].subarray(off, off + len)
        else {
          if (!this.scratch || this.scratch.length < this.hopSize) this.scratch = new Float32Array(this.hopSize)
          dst = this.scratch
        }
        this.stfts[ch].process(
          src.subarray(off, off + len),
          dst,
          len,
          ch === 0 && !this.detStft ? this._decideAndApply : this._applyOnly,
        )
      }
      off += len
    }
  }

  /**
   * Metering since the last read: the power-weighted reduction in dB (≥ 0) and
   * the input / output spectra on the display grid (mean power per band per
   * frame, unconverted). Null when no frame completed.
   */
  readMeter(inOut, outOut, noiseOut = null) {
    if (this.meterFrames === 0) return null
    // ADAPTIVE: the tracked noise's level (dBFS, the frame RMS a learned
    // profile reports) and, × Threshold, on the display grid. NaN in LEARNED.
    this.lastNoiseDb = this.meterNoiseFrames > 0 ? this.meterNoise / this.meterNoiseFrames : NaN
    if (noiseOut) {
      const nf = this.meterNoiseFrames
      let last = 0
      for (let b = 0; b < noiseOut.length; b++) {
        const count = this.meterBandCount[b]
        if (nf > 0 && count > 0) last = this.meterNoiseBands[b] / (count * nf)
        noiseOut[b] = nf > 0 ? last : 0
      }
    }
    this.meterNoise = 0
    this.meterNoiseFrames = 0
    this.meterNoiseBands.fill(0)
    const reductionDb = this.meterP > 0 ? -10 * Math.log10(Math.max(this.meterGP, 1e-30) / this.meterP) : 0
    const frames = this.meterFrames
    for (let b = 0; b < this.meterIn.length; b++) {
      const count = this.meterBandCount[b]
      // A low band narrower than one bin holds none: borrow the band below
      // (or, for the first, the first band with a bin) rather than read silence.
      if (count === 0) {
        let src = b - 1
        if (src < 0) { src = 0; while (src < this.meterIn.length - 1 && this.meterBandCount[src] === 0) src++ }
        if (src < b) { inOut[b] = inOut[src]; outOut[b] = outOut[src]; continue }
        const c = Math.max(1, this.meterBandCount[src]) * frames
        inOut[b] = this.meterIn[src] / c
        outOut[b] = this.meterOut[src] / c
        continue
      }
      const c = count * frames
      inOut[b] = this.meterIn[b] / c
      outOut[b] = this.meterOut[b] / c
    }
    this.meterIn.fill(0)
    this.meterOut.fill(0)
    this.meterP = 0
    this.meterGP = 0
    this.meterFrames = 0
    return reductionDb
  }
}

/**
 * One-shot offline convenience for tests and scripts: a whole buffer through a
 * fresh kernel, UNTRIMMED (output lags input by latencySamples, as the
 * worklet's does). The app renders through an OfflineAudioContext instead.
 */
export function processDenoiserBuffer(channelData, sampleRate, params = {}) {
  const kernel = new DenoiserKernel(sampleRate)
  kernel.setParams(params)
  const n = channelData[0].length
  const output = channelData.map(() => new Float32Array(n))
  const BLOCK = 128
  for (let off = 0; off < n; off += BLOCK) {
    const len = Math.min(BLOCK, n - off)
    kernel.process(
      channelData.map(c => c.subarray(off, off + len)),
      output.map(c => c.subarray(off, off + len)),
      len,
    )
  }
  return { channelData: output, latencySamples: kernel.latencySamples }
}

// ── AudioWorklet registration (worklet scope only) ──────────────────────────

if (typeof registerProcessor === 'function') {
  // ~46 ms at 44.1 kHz: four frames per post.
  const METER_INTERVAL_SAMPLES = 2048

  class DenoiserWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.kernel = new DenoiserKernel(sampleRate)
      if (options?.processorOptions?.params) this.kernel.setParams(options.processorOptions.params)
      this.sinceMeter = 0
      this.inBands = new Float32Array(DENOISE_DISPLAY_BANDS)
      this.outBands = new Float32Array(DENOISE_DISPLAY_BANDS)
      this.noiseBands = new Float32Array(DENOISE_DISPLAY_BANDS)
      this.port.onmessage = (e) => {
        const d = e.data
        if (d?.type === 'params') this.kernel.setParams(d.params)
        else if (d?.type === 'delta') this.kernel.setDelta(d.on)
        else if (d?.type === 'reset') this.kernel.reset()
      }
    }

    process(inputs, outputs) {
      const input = inputs[0]
      const output = outputs[0]
      if (!output || output.length === 0) return true
      const n = output[0].length
      if (!input || input.length === 0) {
        for (const ch of output) ch.fill(0)
        return true
      }
      this.kernel.process(input, output, n)

      this.sinceMeter += n
      if (this.sinceMeter >= METER_INTERVAL_SAMPLES) {
        this.sinceMeter = 0
        const reductionDb = this.kernel.readMeter(this.inBands, this.outBands, this.noiseBands)
        if (reductionDb !== null) {
          const noiseDb = this.kernel.lastNoiseDb
          this.port.postMessage({
            type: 'meter', reductionDb, inBands: this.inBands, outBands: this.outBands,
            // Tracked noise (ADAPTIVE only): its level and, × Threshold, per band.
            noiseDb: Number.isFinite(noiseDb) ? noiseDb : null,
            noiseBands: Number.isFinite(noiseDb) ? this.noiseBands : null,
          })
        }
      }
      return true
    }
  }

  registerProcessor('denoiser-processor', DenoiserWorkletProcessor)
}
