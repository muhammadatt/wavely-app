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
 * DISTANCE (distanceMix > 0, dev only): before any of this, each channel's
 * spectrum goes through the Dereverb plugin's online WPE (dsp/wpeOnline.js),
 * capped at |Y| per bin and blended with Y by the mix; the gain is decided on
 * the result. The solve is spread over the hop after its frame, so the output
 * leaves a hop later — always, so DISTANCE never moves the audio.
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

import { hannPeriodic } from './dsp/stft.js'
import { getFFT, rfftBinCount } from './dsp/fft.js'
import { OnlineWpe } from './dsp/wpeOnline.js'
import {
  DENOISE_FFT_SIZE, DENOISE_HOP_SIZE, DD_ALPHA, XI_MIN, lsaGain, xiMinFor, overSubtractionFor,
  DENOISE_DISPLAY_BANDS, displayBandMap, NoiseTracker, powerToRmsDb, SILENCE_FLOOR_DB,
} from './dsp/spectralDenoise.js'

/**
 * fftSize of the STFT plus one hop: a frame's DISTANCE (WPE) solve is spread
 * over the hop after it (see DenoiseChannel), so its output leaves a hop
 * later. Constant — the same with DISTANCE off — so turning it on or off never
 * moves the audio.
 */
export const DENOISER_LATENCY_SAMPLES = DENOISE_FFT_SIZE + DENOISE_HOP_SIZE

/**
 * DISTANCE (December 2026, dev only): online WPE (dsp/wpeOnline.js, the
 * Dereverb plugin's) on the same STFT, BEFORE the noise gain. 0 = off (no WPE
 * runs). The filter learns the room as it plays, so the pre-roll is the
 * Dereverb plugin's 4 s.
 */
export const DENOISER_DISTANCE_PREROLL_S = 4
/** The offline DISTANCE tally skips this much of the sample while the filter learns the room (~1.2 s of memory). */
const DISTANCE_TALLY_SETTLE_S = 1.5

/** A frame's bins are solved in this interleaved order (every 8th, then the next offset) — dereverbProcessor.js. */
function interleavedOrder(F, stride) {
  const order = new Int32Array(F)
  let n = 0
  for (let o = 0; o < stride; o++) for (let f = o; f < F; f += stride) order[n++] = f
  return order
}

/** TRANSIENTS (bench): envelope blocks (1.45 ms at 44.1 kHz) and the burst test — loudest block over the median. */
const TRANSIENT_BLOCK = 64
const TRANSIENT_CREST = 10 ** (9 / 10)
const TRANSIENT_LO_DB = 4
const TRANSIENT_HI_DB = 10
const TRANSIENT_MIN_BG = 0.5
const TRANSIENT_EDGE = 0.003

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

export function denoiserPreRollS(noiseMode, distance = 0) {
  const base = noiseMode === 'adaptive' ? DENOISER_ADAPTIVE_PREROLL_S : DENOISER_PREROLL_S
  return distance > 0 ? Math.max(base, DENOISER_DISTANCE_PREROLL_S) : base
}

export const DENOISER_KERNEL_DEFAULTS = {
  profile: null, // Float32Array of |X|² per bin — the noise (LEARNED) or the tracker's seed (ADAPTIVE)
  noiseMode: 'learned', // 'learned' | 'adaptive'
  reductionDb: 12, // depth of the gain floor
  // TRANSIENTS (CLICKS; December 2026, SHIPS ON — owner: an improvement on
  // the stuck echo / noise round a mouth click, if not a cure): a frame whose
  // energy sits in a short burst takes its open gain only around the burst,
  // the rest of the frame the gain its background alone would get. 0 = off,
  // bit-identical to the kernel before it.
  transientLocal: 1,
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
  // ECHO's own depth (dB): the floor a bin the predicted tail dominates is
  // held above, blended per bin with Reduction's by the tail's share of the
  // noise + tail. 'auto' (ships) = echoDepthFor(ECHO); a number = that depth;
  // null = Reduction's, one shared floor (before December 2026).
  reverbDepthDb: 'auto',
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
  // DISTANCE: 0–1, the share of the WPE output (a spectral blend with the
  // input, as the Dereverb plugin's Mix). 0 = off: no WPE runs.
  distanceMix: 0,
}

/**
 * Where "late" starts: the reverb estimate is the input this many seconds ago,
 * decayed — about 50 ms, the usual early / late boundary, and at least one
 * whole frame back (2048 / 512: four hops), so a frame never predicts itself.
 */
export const REVERB_LATE_S = 0.05
/**
 * ECHO's own depth (dB) for a fader position (December 2026, owner: NOISE
 * should govern noise alone). Before it, the echo tail shared Reduction's
 * floor, so a gentle NOISE setting also held ECHO back (echo clip, ECHO 50,
 * tail 100 ms after a word: −15.8 dB at Reduction 6, −17.0 at 30). Tied to
 * the fader so ECHO stays one control: 50 → 20 dB, 100 → 40. Past ~20 dB the
 * decision-directed ξ, not the floor, limits the cut, so the top of the
 * fader buys little more echo for its voice cost. Reasoned, not auditioned.
 */
export const ECHO_DEPTH_DB_PER_STEP = 0.4
/** Below this share of the noise + tail, a bin takes NOISE's depth alone (see _gainPass). */
const ECHO_SHARE_FROM = 0.25
export function echoDepthFor(amount) {
  return clamp(+amount || 0, 0, 100) * ECHO_DEPTH_DB_PER_STEP
}

/**
 * REVERB (the `distance` param, 0–100) → the kernel's blend (owner, December
 * 2026): the fader is IN dB, 0.4 dB of reverberation off a step, so 50 takes
 * 20 dB and 100 takes 40 — even travel like NOISE's. It was the blend itself
 * (distance / 100), which leaves 20·log10(1 − mix) dB: −6 at 50, −20 at 90,
 * most of the change in the last tenth of the fader. 100 is a 0.99 blend
 * (−40 dB), not 1.
 */
export const REVERB_DB_PER_STEP = 0.4
export function distanceMixFor(distance) {
  const v = clamp(+distance || 0, 0, 100)
  return v > 0 ? 1 - 10 ** (-(v * REVERB_DB_PER_STEP) / 20) : 0
}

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

/**
 * One channel's framing, DISTANCE solve and synthesis (the Dereverb plugin's
 * DereverbChannel on the denoiser's periodic Hann): at each hop boundary the
 * frame just completed is transformed (startFrame) and, with DISTANCE on, its
 * WPE solve is spread over the next hop (solveTo); at the following boundary
 * it is finished (finishWpe), the kernel decides one gain on all channels and
 * each channel synthesises its frame with it (synth).
 */
class DenoiseChannel {
  constructor(fft, window, size, hop) {
    this.fft = fft
    this.window = window
    this.size = size
    this.hop = hop
    this.F = rfftBinCount(size)
    this.inRing = new Float64Array(size)
    this.frame = new Float64Array(size)
    // The pending frame: Y (the input, kept for MIX / DELTA / the meter) and
    // Z (WPE's output, solved in place; = Y with DISTANCE off).
    this.yRe = new Float64Array(this.F)
    this.yIm = new Float64Array(this.F)
    this.zRe = new Float64Array(this.F)
    this.zIm = new Float64Array(this.F)
    this.ola = new Float64Array(size)
    this.olaWin = new Float64Array(size)
    this.outCap = size + 2 * hop
    this.outRing = new Float64Array(this.outCap)
    this.wpe = null // allocated on first use (~3.7 MB of P per channel)
    this.wpeFresh = true // the filter starts over at the next frame
    this.order = null
    this.reset()
  }

  reset() {
    this.inRing.fill(0)
    this.inWrite = 0
    this.ola.fill(0)
    this.olaWin.fill(0)
    this.outRing.fill(0)
    this.outRead = 0
    // Two hops of silence pre-loaded: one the plain STFT needs, one for the
    // deferred solve — with the framing, exactly DENOISER_LATENCY_SAMPLES.
    this.outWrite = 2 * this.hop
    this.pending = false
    this.wpeFrame = false
    this.solved = 0
    this.wpeFresh = true
  }

  /** Join `lead`'s clock (a channel that appears mid-stream). */
  alignTo(lead) {
    this.inWrite = lead.inWrite
    this.outRead = lead.outRead
    this.outWrite = lead.outWrite
  }

  /** Window and transform the frame that just completed; begin its WPE solve. */
  startFrame(distanceOn) {
    const { inRing, frame, window, size } = this
    let r = this.inWrite // the oldest sample sits at the write cursor
    for (let i = 0; i < size; i++) {
      frame[i] = inRing[r] * window[i]
      r = r + 1 === size ? 0 : r + 1
    }
    this.fft.rfft(frame, this.yRe, this.yIm)
    this.zRe.set(this.yRe)
    this.zIm.set(this.yIm)
    this.pending = true
    this.solved = 0
    this.wpeFrame = distanceOn
    if (distanceOn) {
      if (!this.wpe) {
        this.wpe = new OnlineWpe(this.F)
        this.order = interleavedOrder(this.F, 8)
      } else if (this.wpeFresh) this.wpe.reset()
      this.wpeFresh = false
      this.wpe.beginFrame(this.zRe, this.zIm)
    }
  }

  solveTo(upTo) {
    if (!this.wpeFrame || upTo <= this.solved) return
    this.wpe.processBins(this.zRe, this.zIm, this.solved, upTo, this.order)
    this.solved = upTo
  }

  /**
   * Finish the pending frame's WPE solve and blend: Z ← mix·min(Z, |Y|) + (1 − mix)·Y.
   * `keepR` (the offline DISTANCE tally): also keep R = Y − min(Z, |Y|), the
   * reverberation DISTANCE 100 takes off this frame, whatever `mix` is.
   */
  finishWpe(mix, keepR = false) {
    if (!this.wpeFrame) return
    this.solveTo(this.F)
    this.wpe.endFrame()
    const { zRe, zIm, yRe, yIm } = this
    const dry = 1 - mix
    const rRe = keepR ? (this.rRe ??= new Float64Array(this.F)) : null
    const rIm = keepR ? (this.rIm ??= new Float64Array(this.F)) : null
    for (let f = 0; f < this.F; f++) {
      // ⚠ NEVER LOUDER THAN THE INPUT, bin by bin (dereverbProcessor.js): a Z
      // above Y is the prediction being wrong (after a seek or a stop). Z
      // keeps its phase at Y's magnitude; the filter learned from the uncapped Z.
      let zr = zRe[f]
      let zi = zIm[f]
      const pz = zr * zr + zi * zi
      const py = yRe[f] * yRe[f] + yIm[f] * yIm[f]
      if (pz > py) {
        const g = pz > 0 ? Math.sqrt(py / pz) : 0
        zr *= g
        zi *= g
      }
      if (rRe) {
        rRe[f] = yRe[f] - zr
        rIm[f] = yIm[f] - zi
      }
      zRe[f] = mix * zr + dry * yRe[f]
      zIm[f] = mix * zi + dry * yIm[f]
    }
  }

  /** Apply the gain (DELTA: what is removed, Y − g·Z), synthesise, emit one hop. */
  synth(gain, delta, tGain = null, mask = null) {
    const { zRe, zIm, yRe, yIm, frame, window, ola, olaWin, size, hop, F } = this
    if (mask) {
      // TRANSIENTS: the background's gain everywhere, the full frame's on the
      // burst — Z·g + m(n)·IFFT(Z·(gT − g)); DELTA = y − that.
      const dRe = this.dRe ??= new Float64Array(F)
      const dIm = this.dIm ??= new Float64Array(F)
      const dt = this.dt ??= new Float64Array(size)
      for (let f = 0; f < F; f++) {
        const d = tGain[f] - gain[f]
        dRe[f] = zRe[f] * d
        dIm[f] = zIm[f] * d
        zRe[f] *= gain[f]
        zIm[f] *= gain[f]
      }
      this.fft.irfft(dRe, dIm, dt)
      this.fft.irfft(zRe, zIm, frame)
      for (let i = 0; i < size; i++) frame[i] += mask[i] * dt[i]
      if (delta) {
        this.fft.irfft(yRe, yIm, dt)
        for (let i = 0; i < size; i++) frame[i] = dt[i] - frame[i]
      }
    } else {
    if (delta) {
      for (let f = 0; f < F; f++) {
        zRe[f] = yRe[f] - gain[f] * zRe[f]
        zIm[f] = yIm[f] - gain[f] * zIm[f]
      }
    } else {
      for (let f = 0; f < F; f++) {
        zRe[f] *= gain[f]
        zIm[f] *= gain[f]
      }
    }
    this.fft.irfft(zRe, zIm, frame)
    }
    for (let i = 0; i < size; i++) {
      const w = window[i]
      ola[i] += frame[i] * w
      olaWin[i] += w * w
    }
    for (let i = 0; i < hop; i++) {
      const d = olaWin[i]
      this.outRing[this.outWrite] = d > 1e-12 ? ola[i] / d : 0
      this.outWrite = this.outWrite + 1 === this.outCap ? 0 : this.outWrite + 1
    }
    ola.copyWithin(0, hop)
    ola.fill(0, size - hop)
    olaWin.copyWithin(0, hop)
    olaWin.fill(0, size - hop)
    this.pending = false
    this.wpeFrame = false
  }
}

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

    // Framing (DenoiseChannel): one per channel, on one shared hop clock.
    this.fft = getFFT(this.fftSize)
    this.window = hannPeriodic(this.fftSize)
    this.channels = []
    this.sinceHop = 0
    this.distanceMix = 0
    this.distanceTally = false
    this.framePartSilent = false // the pending frame's, taken when it started
    this.detRe = new Float64Array(bins) // the channel mean the gain is decided on
    this.detIm = new Float64Array(bins)
    this.inPowers = null // the INPUT's power for the meter, with DISTANCE on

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

    this.setParams({})
  }

  get latencySamples() {
    return this.fftSize + this.hopSize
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
    // ECHO's depth: its own floor / ξmin / β, blended per bin in _gainPass.
    const dp = p.reverbDepthDb
    const ed = dp === null ? NaN : dp === undefined || dp === 'auto' ? echoDepthFor(amount) : +dp
    if (Number.isFinite(ed)) {
      const fe = 10 ** (-clamp(ed, 0, 60) / 20)
      const xe = p.xiRule === 'fixed' ? XI_MIN : xiMinFor(fe, t)
      const be = p.deepRule === 'off' ? 1 : overSubtractionFor(clamp(ed, 0, 60))
      this.echoDepth = { lnFn: Math.log(this.floor), lnFe: Math.log(fe), lnXn: Math.log(this.xiMin), lnXe: Math.log(xe), bn: this.beta, be }
    } else this.echoDepth = null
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

    // DISTANCE: turned on, each channel's filter starts over at its next frame
    // rather than resume a room learned on audio heard before.
    const mix = clamp(+p.distanceMix || 0, 0, 1)
    if (mix > 0 && !(this.distanceMix > 0)) for (const ch of this.channels) ch.wpeFresh = true
    this.distanceMix = mix
    this.transientLocal = +p.transientLocal > 0
    // Offline tally only (`distanceTally`, never the worklet): run the WPE
    // filter even at DISTANCE 0 — blended at mix 0, so the audio is the input
    // exactly — to measure the reverberation DISTANCE can take off.
    const tallyDist = !!p.distanceTally
    if (tallyDist && !this.distanceTally && !(mix > 0)) for (const ch of this.channels) ch.wpeFresh = true
    this.distanceTally = tallyDist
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
    for (const ch of this.channels) ch.reset()
    this.sinceHop = 0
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
      if (!this.framePartSilent && powerToRmsDb(P, this.fftSize) > SILENCE_FLOOR_DB) this.tracker.update(P)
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

    const { gain } = this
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

    // TRANSIENTS: the full frame's gain, decided on the state as it stands
    // and kept off it; the state follows the BACKGROUND, decided below.
    this._baseNoise = this.reverbOn ? baseNoise : null
    const bg = this._bgPowers
    if (bg) {
      (this._fullPowers ??= new Float64Array(bins)).set(powers)
      this._gainPass(powers, noise, noisePrefix, this.tGain, true)
      powers.set(bg)
      powerPrefix[0] = 0
      for (let k = 0; k < bins; k++) powerPrefix[k + 1] = powerPrefix[k] + powers[k]
    }
    this._gainPass(powers, noise, noisePrefix, gain, false)
    if (bg) for (let k = 0; k < bins; k++) powers[k] = this._fullPowers[k] // the meter / tally read the full frame

    // With TRANSIENTS the frame is synthesised on two paths — the background
    // gain outside the burst, the full frame's inside it — so the meter and the
    // tally read the gain that delivers the same power: the two paths' power,
    // each on its share of the frame.
    const applied = this.gain
    if (bg) {
      const eff = this._effGain ??= new Float64Array(bins)
      const t = this.tGain
      const share = this._bgShare
      for (let k = 0; k < bins; k++) {
        const full = powers[k]
        const out = Math.min(bg[k] * share, full)
        eff[k] = full > 0 ? Math.sqrt((gain[k] * gain[k] * out + t[k] * t[k] * (full - out)) / full) : gain[k]
      }
      this.gain = eff
    }
    // Voice = well over the noise AND the predicted tail, so a reverb tail cut
    // away is not counted as voice lost.
    if (this.voiceTally) this._tallyVoice(powers, baseNoise, this.reverbTrack ? this.reverbLate : null)
    this._meter(powers)
    this.gain = applied
  }

  /**
   * MMSE-LSA per bin (decision-directed a priori SNR), then the smoothing,
   * into `out`. `scratch`: read the state, write none of it (TRANSIENTS' full
   * frame, decided beside the background that carries the state on).
   */
  _gainPass(powers, noise, noisePrefix, out, scratch) {
    const bins = powers.length
    const { prefix, halfWidth, floor, timeCoef, xiMin, beta } = this
    const P = this._gp ??= new Float64Array(bins)
    const powerPrefix = this._gpPrefix ??= new Float64Array(bins + 1)
    powerPrefix[0] = 0
    for (let k = 0; k < bins; k++) powerPrefix[k + 1] = powerPrefix[k] + powers[k]
    const prevClean = this.prevClean
    const smoothGain = this.smoothGain
    const nextClean = scratch ? (this._sc ??= new Float64Array(bins)) : prevClean
    const nextSmooth = scratch ? (this._ss ??= new Float64Array(bins)) : smoothGain
    const gain = out
    const amount = this.smoothAmount
    // ECHO's own depth: where the tail makes up a share (1 − w) of what the
    // gain decides against, that share of the floor, ξmin and β are ECHO's.
    const ed = this.echoDepth && this._baseNoise ? this.echoDepth : null
    const base = this._baseNoise
    const floors = ed ? (this._floors ??= new Float64Array(bins)) : null
    for (let k = 0; k < bins; k++) {
      const n = noise[k]
      const gamma = powers[k] / n
      let b = beta, xm = xiMin
      if (ed) {
        // The tail's share, with ECHO_SHARE_FROM taken off: on steady noise
        // the estimate (its own past, weighted as steady) is a few % of the
        // total and must leave the noise at NOISE's depth.
        const share = 1 - base[k] / n
        const v = share > ECHO_SHARE_FROM ? (share - ECHO_SHARE_FROM) / (1 - ECHO_SHARE_FROM) : 0
        const w = 1 - v
        floors[k] = Math.exp(w * ed.lnFn + v * ed.lnFe)
        xm = Math.exp(w * ed.lnXn + v * ed.lnXe)
        b = w * ed.bn + v * ed.be
      }
      let xi = DD_ALPHA * (prevClean[k] / n) + (1 - DD_ALPHA) * Math.max(gamma - b, 0)
      if (xi < xm) xi = xm
      const g = lsaGain(xi, gamma)
      P[k] = g
      nextClean[k] = g * g * powers[k]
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
        // (Written so a non-finite SNR — prefix sums cancelling near Nyquist on
        // a low-rate source — reads as noise rather than poisoning the gain.)
        const presence = snrDb > 2 ? (snrDb >= 10 ? 1 : (snrDb - 2) / 8) : 0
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
      nextSmooth[k] = sm
      const f = floors ? floors[k] : floor
      gain[k] = f + (1 - f) * sm
    }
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
      // ECHO's AVAILABLE area (owner, December 2026: on REVERB's footing):
      // the predicted tail itself, at the estimate, on every cell where it
      // stands over the noise mean — speech included, as REVERB's R is. The
      // panel draws what the fader's depth leaves of it, so an ECHO move
      // needs no re-measurement.
      if (late && late[k] >= noise[k] * inv) {
        if (!t.tailCellsB) {
          t.tailCellsB = new Float64Array(DENOISE_DISPLAY_BANDS)
          t.tailInB = new Float64Array(DENOISE_DISPLAY_BANDS)
        }
        t.tailCellsB[b]++
        t.tailInB[b] += late[k]
      }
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

  /**
   * DISTANCE's half of the offline tally (`distanceTally`): per display band,
   * the power of R — the reverberation WPE predicts and DISTANCE 100 removes
   * (DenoiseChannel.finishWpe) — on the cells where it stands over the noise
   * mean, before the cut and after this frame's noise gain. What DISTANCE m
   * leaves of it is (1 − m)² of the after (the blend is linear in R); the
   * panel scales it, so a DISTANCE move needs no re-measurement. The first
   * DISTANCE_TALLY_SETTLE_S are left out while the filter learns the room.
   */
  _tallyDistance(nDet) {
    const t = this.voiceTally
    const noise = this.noise
    if (!noise) return
    if (t.distSkip == null) t.distSkip = Math.round((DISTANCE_TALLY_SETTLE_S * this.sampleRate) / this.hopSize)
    if (t.distSkip > 0) { t.distSkip--; return }
    if (!t.distCellsB) {
      t.distCellsB = new Float64Array(DENOISE_DISPLAY_BANDS)
      t.distInB = new Float64Array(DENOISE_DISPLAY_BANDS)
      t.distOutB = new Float64Array(DENOISE_DISPLAY_BANDS)
      t.distIn = 0
      t.distOut = 0
    }
    const { gain, bandMap } = this
    const chans = this.channels
    const inv = 1 / this.thresholdLin
    const s = 1 / nDet
    for (let k = 0; k < this.binCount; k++) {
      const b = bandMap[k]
      if (b < 0) continue
      let r = 0
      let i = 0
      for (let c = 0; c < nDet; c++) { r += chans[c].rRe[k]; i += chans[c].rIm[k] }
      r *= s
      i *= s
      const p = r * r + i * i
      if (!(p >= noise[k] * inv)) continue
      const gp = gain[k] * gain[k] * p
      t.distCellsB[b]++
      t.distInB[b] += p
      t.distOutB[b] += gp
      t.distIn += p
      t.distOut += gp
    }
  }

  /** IN is the input's power (before DISTANCE as well), OUT the gain on what the gain was decided on. */
  _meter(powers) {
    const { gain, bandMap, meterIn, meterOut } = this
    const inP = this.inPowers ?? powers
    for (let k = 0; k < powers.length; k++) {
      const p = inP[k]
      const gp = gain[k] * gain[k] * powers[k]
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

  /**
   * TRANSIENTS: find a short burst in this frame (a click) and, if there is
   * one, set the BACKGROUND's power (the frame with the burst cut out) for
   * _decide, and return the burst's time mask m(n) (1 on the burst, 0 on
   * the background) for synth. Null when the frame holds no burst.
   *
   * Why: the frame is 2048 samples (46 ms) and overlaps by a hop, so a 2 ms
   * click sits in four frames and opens the gain over ±46 ms of whatever is
   * around it — on the owner's clips a 90 ms hole in the cut, the noise and
   * room tail heard through it ("the echo sticks to the click").
   */
  _transientMask(re, im) {
    const size = this.fftSize
    const td = this._td ??= new Float64Array(size)
    const noise = this.noise
    if (!noise) return null
    // The envelope is read on the NOISE-WHITENED frame: steady noise is then
    // flat in time and level across the spectrum, so a click stands out of
    // it at any colour of noise (a low rumble hid the clicks broadband).
    const wRe = this._wRe ??= new Float64Array(this.binCount)
    const wIm = this._wIm ??= new Float64Array(this.binCount)
    // With ECHO the background is the noise plus the room's tail (last frame's estimate).
    const late = this.reverbOn ? this.reverbLate : null
    for (let k = 0; k < this.binCount; k++) {
      // A bin with no noise (above a low-rate source's band) is left out.
      const nk = noise[k] + (late ? late[k] : 0)
      const s = nk > 1e-18 ? 1 / Math.sqrt(nk) : 0
      wRe[k] = re[k] * s
      wIm[k] = im[k] * s
    }
    this.fft.irfft(wRe, wIm, td)
    const w = this.window
    const B = TRANSIENT_BLOCK
    const nb = size / B
    const e = this._tdE ??= new Float64Array(nb)
    const valid = this._tdV ??= new Uint8Array(nb)
    const sorted = this._tdS ??= new Float64Array(nb)
    let nv = 0
    for (let b = 0; b < nb; b++) {
      let s = 0
      let ww = 0
      for (let i = b * B; i < (b + 1) * B; i++) { s += td[i] * td[i]; ww += w[i] * w[i] }
      valid[b] = ww / B >= TRANSIENT_EDGE ? 1 : 0
      e[b] = valid[b] ? s / ww : 0
      if (valid[b]) sorted[nv++] = e[b]
    }
    if (nv < 8) return null
    const v = sorted.subarray(0, nv).sort()
    const med = v[nv >> 1]
    const max = v[nv - 1]
    if (!(med > 1e-20) || max < med * TRANSIENT_CREST) return null
    // Per block: 0 within TRANSIENT_LO_DB of the background, 1 from
    // TRANSIENT_HI_DB over it; spread one block either side.
    const mb = this._tdM ??= new Float64Array(nb)
    let last = 0
    for (let b = 0; b < nb; b++) {
      if (!valid[b]) { mb[b] = -1; continue }
      const db = 10 * Math.log10(e[b] / med)
      mb[b] = last = db <= TRANSIENT_LO_DB ? 0 : db >= TRANSIENT_HI_DB ? 1 : (db - TRANSIENT_LO_DB) / (TRANSIENT_HI_DB - TRANSIENT_LO_DB)
    }
    for (let b = nb - 1; b >= 0; b--) if (mb[b] < 0) mb[b] = last; else last = mb[b]
    const md = this._tdD ??= new Float64Array(nb)
    for (let b = 0; b < nb; b++) md[b] = Math.max(mb[b], b > 0 ? mb[b - 1] : 0, b + 1 < nb ? mb[b + 1] : 0)
    // Per sample: linear between block centres.
    const m = this._mask ??= new Float64Array(size)
    let keep = 0
    let all = 0
    for (let i = 0; i < size; i++) {
      const x = (i + 0.5) / B - 0.5
      const b0 = Math.max(0, Math.min(nb - 1, Math.floor(x)))
      const b1 = Math.min(nb - 1, b0 + 1)
      const f = Math.max(0, Math.min(1, x - b0))
      const mi = md[b0] + (md[b1] - md[b0]) * f
      m[i] = mi
      const ww = w[i] * w[i]
      all += ww
      keep += ww * (1 - mi) * (1 - mi)
    }
    // Most of the frame must be background, or the burst IS the frame.
    if (keep < all * TRANSIENT_MIN_BG) return null
    // The background's spectrum: the frame with the burst cut out, its power
    // scaled back to a whole frame's.
    this.fft.irfft(re, im, td)
    for (let i = 0; i < size; i++) td[i] *= 1 - m[i]
    const bRe = this._bRe ??= new Float64Array(this.binCount)
    const bIm = this._bIm ??= new Float64Array(this.binCount)
    this.fft.rfft(td, bRe, bIm)
    const sc = all / keep
    const bg = this._bgP ??= new Float64Array(this.binCount)
    for (let k = 0; k < this.binCount; k++) bg[k] = (bRe[k] * bRe[k] + bIm[k] * bIm[k]) * sc
    this._bgPowers = bg
    this._bgShare = keep / all // of the frame's power, outside the burst
    this.tGain ??= new Float64Array(this.binCount)
    return m
  }

  _ensureChannels(n) {
    // ⚠ A channel that appears mid-stream (the worklet starts mono and turns
    // stereo at the first Play) joins channel 0's clock: one gain is decided
    // per frame and every channel applies it, so their frames must fall on the
    // same samples. With a frame pending it transforms its own (silent) one.
    while (this.channels.length < n) {
      const ch = new DenoiseChannel(this.fft, this.window, this.fftSize, this.hopSize)
      const lead = this.channels[0]
      if (lead) {
        ch.alignTo(lead)
        if (lead.pending) ch.startFrame(false)
      }
      this.channels.push(ch)
    }
  }

  /** A hop completed: finish the pending frame on every channel, decide, synthesise; start the next. */
  _hop(nIn) {
    const chans = this.channels
    const lead = chans[0]
    const bins = this.binCount
    if (lead.pending) {
      const mix = this.distanceMix
      const keepR = !!(this.distanceTally && this.voiceTally && lead.wpeFrame)
      for (const ch of chans) ch.finishWpe(mix, keepR)
      // Decide on the mean of the channels the input carries (the profile is
      // learned on the same mix), or on channel 0's own spectrum.
      const nDet = Math.min(nIn, chans.length)
      let re = lead.zRe
      let im = lead.zIm
      if (nDet > 1) {
        re = this.detRe
        im = this.detIm
        re.set(lead.zRe)
        im.set(lead.zIm)
        for (let c = 1; c < nDet; c++) {
          const { zRe, zIm } = chans[c]
          for (let k = 0; k < bins; k++) { re[k] += zRe[k]; im[k] += zIm[k] }
        }
        const s = 1 / nDet
        for (let k = 0; k < bins; k++) { re[k] *= s; im[k] *= s }
      }
      // With DISTANCE the meter's IN is the input before it.
      this.inPowers = null
      if (lead.wpeFrame) {
        const P = this.inPowers = this._inPow ??= new Float64Array(bins)
        const s = 1 / nDet
        for (let k = 0; k < bins; k++) {
          let r = 0
          let i = 0
          for (let c = 0; c < nDet; c++) { r += chans[c].yRe[k]; i += chans[c].yIm[k] }
          r *= s
          i *= s
          P[k] = r * r + i * i
        }
      }
      const mask = this.transientLocal ? this._transientMask(re, im) : null
      this._decide(re, im, bins)
      if (keepR) this._tallyDistance(nDet)
      this._bgPowers = null
      for (const ch of chans) ch.synth(this.gain, this.delta, mask ? this.tGain : null, mask)
    }
    // ADAPTIVE: a frame that still holds a run of zeros is not tracked (see _decide).
    this.framePartSilent = this.sampleCount - this.lastZeroRunAt < this.fftSize + this.hopSize
    const on = this.distanceMix > 0 || this.distanceTally
    for (const ch of chans) ch.startFrame(on)
  }

  /**
   * Process one block. Every channel advances on one shared hop clock, and a
   * frame's DISTANCE solve is spread over the hop after it, in step with it.
   */
  process(inputChannels, outputChannels, n) {
    const nIn = inputChannels.length
    const nOut = outputChannels.length
    if (nIn === 0 || n === 0) {
      for (let ch = 0; ch < nOut; ch++) outputChannels[ch].fill(0, 0, n)
      return
    }
    this._ensureChannels(Math.max(nOut, nIn))
    const chans = this.channels
    const nCh = chans.length
    const size = this.fftSize
    const hop = this.hopSize
    let since = this.sinceHop
    for (let i = 0; i < n; i++) {
      // Runs of exact digital zeros (a stopped transport, a silence segment,
      // the STFT's own start), noted before the frame they end up in starts.
      let zero = true
      for (let c = 0; c < nIn && zero; c++) if (inputChannels[c][i] !== 0) zero = false
      this.zeroRun = zero ? this.zeroRun + 1 : 0
      this.sampleCount++
      if (this.zeroRun >= ZERO_RUN_SAMPLES) this.lastZeroRunAt = this.sampleCount
      // ⚠ EVERY CHANNEL ADVANCES, even one this block does not carry (Web
      // Audio hands a worklet mono while the transport is stopped): a channel
      // left behind came back on another hop phase. It takes the last input.
      for (let c = 0; c < nCh; c++) {
        const ch = chans[c]
        ch.inRing[ch.inWrite] = inputChannels[c < nIn ? c : nIn - 1][i]
        ch.inWrite = ch.inWrite + 1 === size ? 0 : ch.inWrite + 1
      }
      if (++since === hop) {
        since = 0
        this._hop(nIn)
      }
      for (let c = 0; c < nCh; c++) {
        const ch = chans[c]
        if (c < nOut) outputChannels[c][i] = ch.outRing[ch.outRead]
        ch.outRead = ch.outRead + 1 === ch.outCap ? 0 : ch.outRead + 1
      }
    }
    this.sinceHop = since
    // Solve the pending frames in step with the hop: by the end of this block,
    // the share of bins the share of the hop that has passed.
    if (chans[0].wpeFrame) {
      const F = this.binCount
      const upTo = Math.min(F, Math.ceil((F * since) / hop))
      for (let c = 0; c < nCh; c++) chans[c].solveTo(upTo)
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
