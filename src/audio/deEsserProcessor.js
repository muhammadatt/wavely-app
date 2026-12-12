/**
 * Dynamic De-Esser — worklet kernel.
 *
 * Softens sibilance and harshness on close-miked voice without taking average
 * brightness with it. The problem it targets is EPISODIC, not spectral: a
 * well-recorded voice's long-term spectrum is usually fine, and what reads as
 * harsh is individual consonants spiking 10–15 dB over the vowels around them
 * for 20–40 ms. So the audio path holds exactly one element — a high shelf
 * whose gain moves — and everything else is detection:
 *
 *   Module A  phase rotator: three all-passes (3.2 / 5.6 / 9 kHz) on the
 *             DETECTOR branch, lowering the sibilant's crest factor so the
 *             follower tracks HF energy rather than individual peaks.
 *   Module B  dynamic HF shelf: 4 kHz HP detector → peak follower (2 ms
 *             attack, Release outside vowels, 10 ms inside them) → soft-knee
 *             gain computer → 4.5 kHz shelf, 0 to −D_max dB. The 'band' shape
 *             (default) adds an opposite shelf at 11 kHz so the cut returns to
 *             flat and leaves the air above ~14 kHz alone.
 *   Module C  adaptive threshold: a slow 200 Hz–3 kHz RMS follower raises T
 *             when there is vowel energy for a sibilant to hide under. It only
 *             ever RAISES it — letting it drop in quiet passages would engage
 *             on breath, which is the one thing this processor must not do.
 *
 * Specification: "Dynamic De-Esser — Plugin Specification" (Claude doc,
 * 2026-09-25). Every constant in DE_ESSER_TUNING is quoted from it.
 *
 * Below threshold the shelf sits at exactly 0 dB, and an RBJ shelf at 0 dB has
 * identical numerator and denominator, so the processor is BIT-transparent
 * there rather than merely near it. That is the mechanism behind "preserve
 * air", and `test/dsp/deEsser.test.js` pins it.
 *
 * This file is BOTH a normal ES module and an AudioWorklet module (registers
 * 'de-esser-processor'). It imports from ./dsp/, which is why its loader
 * pulls it through `?worker&url` — see deEsserWorkletLoader.js.
 *
 * Portability (a Python port is anticipated): time constants live in ms and
 * are converted at the running rate, biquad state is explicit, the gain
 * computer and the threshold law are pure functions, and every default is one
 * plain JSON-serialisable object.
 */

import {
  allpass, highpass, lowpass, highShelf, groupDelaySeconds, magnitudeResponseDb, DENORMAL_FLOOR,
  BiquadCascade,
} from './dsp/biquad.js'
import { airBandSections, AIR_BANDS } from './dsp/airBandCurve.js'
import { riseCoeff } from './dsp/envelope.js'

/** Internal constants, fixed at build time. Quoted from the spec's table. */
export const DE_ESSER_TUNING = {
  // Module A
  apFreqsHz: [3200, 5600, 9000],
  apQs: [0.7, 0.8, 0.7],
  maxGroupDelayMs: 2.0,
  // Module B
  shelfFreqHz: 4500,
  shelfQ: 0.7,
  detHpFreqHz: 4000,
  detHpQ: 0.7,
  attackMs: 2.0,
  // Band shape: the 4.5 kHz shelf followed by an equal and opposite shelf at
  // 11 kHz, so the cut returns to flat and the air above ~14 kHz is left
  // alone. Q 0.8 is the widest return that barely boosts (≤ 0.35 dB at the
  // 24 dB maximum). The two shelves overlap, so the pair bottoms out short of
  // its nominal gain — by a factor that grows with depth (×1.17 at 1 dB to
  // ×1.30 at 12, at 44.1 kHz) and with sample rate (×1.51 at 12 dB, 96 kHz).
  // No constant covers that; `bandDepthComp` solves it per rate instead, so
  // the band's deepest point is the depth asked for in both shapes.
  returnFreqHz: 11000,
  returnQ: 0.8,
  // Vowel release: while the low/mid band is voiced, the HF follower releases
  // at `vowelReleaseMs` instead of the Release setting. Carryover lands on the
  // vowel after an "s"; the gaps inside a consonant run are unvoiced, so they
  // keep the slow release and do not chatter.
  vowelReleaseMs: 10,
  voicedAttackMs: 3,
  // ⚠ 5 ms, not slower: a lingering voicing flag from the vowel BEFORE an "s"
  // fires the fast release inside the "s" and under-treats it. At 20 ms the
  // in-phrase sibilant lost 0.5 dB of reduction; at 5 ms it loses 0.1.
  voicedDecayMs: 5,
  voicedFloorDb: -40, // L_ref − 20: below this nothing counts as voiced
  voicedMarginDb: 0, // voiced needs low/mid above the HF envelope by this much
  // VOICED Air: the lift follows the voicing weight through this one-pole, so
  // it fades rather than steps at a vowel/consonant boundary.
  airVoicedSmoothMs: 5,
  airVoicedDropMs: 1,
  // The Amount macro — see amountToThresholdDb. Threshold, ratio and depth
  // all move linearly, so the cut grows in even steps across the dial.
  // ⚠ The ratio is a TRUE compression ratio (reduction = over·(1 − 1/R)).
  // The spec wrote reduction = over / R, where its "3" was a true 1.5:1.
  thresholdAtZeroDb: -28, // limit as Amount → 0 (0 % itself never engages)
  thresholdAtFullDb: -44,
  compRatioAtZero: 1.0,
  compRatioAtFull: 6.0,
  maxDepthAtFullDb: 24,
  // Duck (the broadband stage) — its own macro. Same threshold line as the
  // EQ; a gentler top ratio and half the depth, because it moves the whole
  // voice's level rather than only its top end.
  duckRatioAtFull: 4.0,
  duckMaxDepthAtFullDb: 12,
  kneeDb: 6.0, // ± around the threshold, quadratic
  // Module C
  lmLowHz: 200,
  lmHighHz: 3000,
  lmQ: 0.7,
  lmAttackMs: 15,
  lmReleaseMs: 150,
  lRefDb: -20,
  maxShiftDb: 8.0,
  // Lisp guard: a cut may never pull the HF detector below the held voice
  // level + this floor. The voice level is the 200 Hz–3 kHz energy with a fast
  // attack and a hold long enough to bridge one sibilant.
  // ⚠ IN DETECTOR UNITS A NORMAL "S" SITS ~12 dB BELOW THE VOICE (HF peak
  // follower against low/mid RMS, synthetic voice) — so a floor at or above
  // 0 blocks every cut. −18 let a normal "s" go ~2.5 dB under its natural
  // level at most, at any Amount (synthetic voice); uncapped, 100 % took it
  // 8.4 dB under.
  // ⚠ −16, NOT −18, MEASURED AGAINST THE SERVER'S clipGainDeEsser CEILINGS
  // (event peak over ±80 ms voiced RMS, its own scripts, two real clips): at
  // −18 a guarded "s" stopped at −1.1 / +1.8 dB, 4–7 below the ACX ceiling
  // (+6) and under every wet-branch one (+3 to +4). −16 stops it at +0.2 /
  // +2.9 and keeps ~60 % of Amount's travel above 40 % (A40→A100: 0.7 / 1.5 dB
  // against 1.2 / 2.5). Tighter flattens the knob: −13 reaches +2.9 / +4.4 but
  // leaves 0.2 / 0.6 dB of travel. The two rules do different jobs — the
  // server takes half the excess over a ceiling, this is a stop — so the
  // floor is not meant to reach the ceiling.
  lispGuardFloorDb: -16,
  voiceAttackMs: 15,
  voiceHoldMs: 500,
  // Tilt-scaled guard. A lisp is an /s/ losing its 5–10 kHz peak; an /f/ or
  // /θ/ has no peak to lose, and sits far enough below the voice that a floor
  // tuned for /s/ blocks it outright — a hot "F" after speech measured 0.0 dB
  // of cut at −16 against −2.5 / −10.9 unguarded (Amount 40 / 100). So the
  // floor relaxes with the fricative's own tilt, 5–10 kHz energy over 2–4 kHz,
  // read on the INPUT so the cut cannot feed back into it: full floor at
  // `tiltPeakedDb` and above, `tiltRelaxDb` lower at `tiltFlatDb` and below.
  // Instantaneous tilt (these filters): that "F" median +6.4, the "s" beside
  // it +19.7. ⚠ THE CLASSES OVERLAP AND THE THRESHOLDS ARE A TRADE, NOT A
  // BOUNDARY: David Greenberg's /s/ and both clips' /ʃ/ peak at 3–5 kHz and
  // read +2 to +9, among the "F"s. 5/15 gave the "F" its whole unguarded cut
  // back (−10.9 at Amount 100) but took David's strident events −3.3 → −8.5
  // (unguarded −10.6) — the guard gone for him. 3/10 gives the "F" −2.5 / −6.0
  // (Amount 40 / 100), David's strident events −4.4, M&B's −6.9 → −7.3, and
  // non-strident events −3.6 → −7.0 / −2.8 → −5.0. 2/8 left the "F" −0.8 / −2.7.
  // ⚠ A /ʃ/ therefore gets a partly relaxed guard; this cue cannot tell it
  // from an /f/, and neither can the server's (it called this "F" strident).
  // ⚠ VOICED SAMPLES KEEP THE FULL FLOOR (guard weight = max(tilt, voicing)):
  // a vowel's tilt is low, and the guard is what keeps bright vowels uncut.
  tiltMidLoHz: 2000,
  tiltMidHiHz: 4000,
  tiltHfLoHz: 5000,
  tiltHfHiHz: 10000,
  tiltAttackMs: 2,
  tiltReleaseMs: 15,
  tiltFlatDb: 3,
  tiltPeakedDb: 10,
  tiltRelaxDb: 20,
  // ⚠ The plosive-burst treatment (T, K, P releases caught by timing and cut
  // harder, guard lifted) MOVED to the Plosive Tamer in October 2026, which
  // runs the same detector with a cut of its own — see plosiveProcessor.js.
  // Voice-led cue: the low/mid band (200 Hz–3 kHz, the voicing follower,
  // 3 ms / 5 ms) against the top band (the detector's own 4 kHz high-pass,
  // squared, 1 ms / 5 ms), in dB. Weight 0 at voiceLedLoDb and below, 1 at
  // voiceLedHiDb and above. Both followers are fast, so unlike the voicing
  // weight — whose margin test reads the SLOW detector and so waits for the
  // "s" to finish releasing — it flips within a few ms of a vowel starting.
  // It drops the Duck's release where the voice leads (duckVowelReleaseMs).
  voiceLedLoDb: 4,
  voiceLedHiDb: 10,
  // The Duck's detector: the same follower as the EQ's, but its release drops
  // to duckVowelReleaseMs where the voice leads. ⚠ Measured before this: the
  // Duck still sat at −3.0 / −2.5 / −1.6 / −0.8 dB 5 / 10 / 15 / 20 ms into
  // the vowel after an "s" (Messy and Bright) — the vowel release follows
  // the voicing weight, which waits on the slow detector. Harmless on the EQ
  // (its tail is top band only); on the broadband Duck it is the vowel's own
  // onset turned down, and most of the voice in Delta. null: no own release.
  duckVowelReleaseMs: 3,
  // Level alignment. Every absolute level in the detector — T_base, L_ref,
  // the voicing floor — is quoted for a file whose gated RMS sits here, and
  // shifts dB-for-dB with the file's measured level. The detector is linear
  // (filters, |x| and x² followers), so this makes the gain curve exactly
  // invariant to how hot the file was recorded. −20 dBFS is the spec's own
  // "typical speaking vowel" (L_ref), so a file there behaves as specified.
  nominalLevelDbfs: -20,
  maxLevelOffsetDb: 24,
  // Implementation
  gainSmoothMs: 0.5,
  // The Duck stage moves the WHOLE signal, the fundamental included, so it
  // cannot follow the band cut's 0.5 ms without modulating the low end
  // audibly. 1 ms, not 3: measured on a 150 Hz tone under ducked sibilants,
  // smoothing only changes splatter above 4 kHz while costing reduction.
  broadbandSmoothMs: 1,
  macroRampMs: 20,
  coeffUpdateSamples: 16,
  meterHz: 30,
}

/**
 * The advanced Sensitivity's range, dB either way: an offset on the threshold
 * Amount sets (both modes), not a threshold of its own. ±12 is a starting
 * range, reasoned, not measured.
 */
export const SENSITIVITY_MAX_DB = 12

/** User-facing parameters. The four controls, minus Listen (a monitor tap). */
export const DE_ESSER_KERNEL_DEFAULTS = {
  // The EQ stage — the dynamic band cut — 0–1. Its detector reads the signal
  // AFTER the Duck stage, so it takes only what the duck left hot.
  amount: 0.4,
  // The Duck stage — a broadband turn-down of the whole "s", shape intact —
  // 0–1, its own macro (duckTo*). 0 does not run it: bit-identical to EQ only.
  duck: 0,
  // Detector high-pass corner, Hz. Higher keeps bright vowels out of the
  // detector; the detector's gain is compensated so an ordinary "s" reads the
  // same at any corner (see detectCompDb). 4000 is the spec's, bit-identical.
  detectHz: 4000,
  // Detector low-pass corner, Hz: with detectHz it makes the detector a BAND.
  // At DETECT_HI_MAX (20000) the low-pass is out of the circuit altogether —
  // bit-identical to the high-pass-only detector this had before.
  detectHiHz: 20000,
  context: 0.5, // 0–1 → κ 0–0.8
  rotator: 'sidechain', // 'off' | 'sidechain' | 'inpath'
  releaseMs: 40, // HF follower release outside vowels. Fixed on the panel
  vowelRelease: true, // let go fast when a vowel starts
  shape: 'band', // 'shelf' (the spec's) | 'band' (returns to flat above 11 kHz)
  // Cap each cut so a sibilant never ends more than the floor below the
  // voice — the lisp guard. It only ever shrinks a cut, so it cannot dull.
  lispGuard: true,
  // The guard's floor, dB relative to the held voice level — the panel's
  // Guard amount (guardToFloorDb). null: the tuning's `lispGuardFloorDb`.
  lispGuardFloorDb: null,
  // The EQ band's lower corner, Hz — the shelf, not the detector. The panel's
  // Band. See bandTuningFor for where the return shelf goes.
  bandHz: 4500,
  // File property, not a patch value: the file's gated RMS minus the nominal
  // level. Measured by the caller over the WHOLE file (see levelOffsetDbFor).
  levelOffsetDb: 0,
  // The panel's advanced SENSITIVITY, dB: lowers both macro thresholds (EQ and
  // Duck) by this much, so positive catches quieter "s". 0 is bit-identical.
  // Clamped to ±SENSITIVITY_MAX_DB. Never moves the lisp guard.
  sensitivityDb: 0,
  // Static Air Band lift (the Air Boost curve) AFTER the dynamic cut, dB.
  // 0 is bit-transparent — the stage does not run at all.
  airDb: 0,
  // 'voiced': the lift follows the voicing weight, so vowels get the air and
  // sibilants and gaps do not — it cannot hand back the cut. 'static': the
  // whole signal, as Air Boost does.
  airMode: 'voiced',
}

/** Air makeup knob range, dB — "a few dB back", not a second Air Boost. */
export const AIR_MAKEUP_MAX_DB = 6
/** The kernel's own clamp (left at its old width: it was the knob plus the most compensation could add). */
export const AIR_TOTAL_MAX_DB = 2 * AIR_MAKEUP_MAX_DB

export const SHAPES = ['shelf', 'band']

/** EQ band corner range, Hz. */
export const BAND_HZ_MIN = 3000
export const BAND_HZ_MAX = 6000

/**
 * The tuning with the EQ band's corner moved to `bandHz`. Below the tuning's
 * own corner the return shelf stays put (the band widens downward); above it,
 * the return moves up in proportion, so the band keeps its shape and slides.
 * ⚠ A FIXED RETURN CANNOT FOLLOW A HIGH CORNER: at 7 kHz, 0.65 octave under
 * the 11 kHz return, a 24 dB cut stopped at −20 and took 16 kHz down 4.5 dB
 * (44.1 kHz) to 10 (96 kHz); 6 kHz already cost 16 kHz 2–5 dB. Moved with the
 * corner the band reaches full depth at every corner and rate.
 */
export function bandTuningFor(bandHz, tuning = DE_ESSER_TUNING) {
  if (bandHz === tuning.shelfFreqHz) return tuning
  const lift = bandHz > tuning.shelfFreqHz ? bandHz / tuning.shelfFreqHz : 1
  return { ...tuning, shelfFreqHz: bandHz, returnFreqHz: tuning.returnFreqHz * lift }
}

/** Detector corner range, Hz. */
export const DETECT_HZ_MIN = 3000
export const DETECT_HZ_MAX = 8000
/** Detector low-pass corner range, Hz. The top of the range IS off. */
export const DETECT_HI_MIN = 4000
export const DETECT_HI_MAX = 20000
/** The closest the two detector corners may sit, as a ratio (a quarter-octave-ish floor). */
export const DETECT_MIN_RATIO = 1.25

const detectCompCache = new Map()
/**
 * Detector gain, dB, that makes an ORDINARY "s" read the same at a raised
 * corner as at the spec's 4 kHz: the reference sibilant (noise shaped by a
 * 5 kHz high-pass and a 9 kHz low-pass, 2nd-order each — the test voice's "s")
 * loses energy through a higher high-pass, and this puts it back. A vowel's
 * top end sits LOWER than the reference, so it loses more than is put back:
 * that difference is the whole point of the control. 0 at 4 kHz, exactly.
 */
export function detectCompDb(sampleRate, detectHz, tuning = DE_ESSER_TUNING, detectHiHz = DETECT_HI_MAX) {
  const key = `${sampleRate}:${detectHz}:${detectHiHz}`
  if (detectCompCache.has(key)) return detectCompCache.get(key)
  const grid = []
  for (let f = 100; f < 0.49 * sampleRate; f *= 1.01) grid.push(f)
  const ref = [highpass(sampleRate, 5000, 0.7), lowpass(sampleRate, 9000, 0.7)]
  const energy = (hz, hi = DETECT_HI_MAX) => {
    const lp = hi < DETECT_HI_MAX ? [lowpass(sampleRate, hi, tuning.detHpQ)] : []
    const db = magnitudeResponseDb([...ref, highpass(sampleRate, hz, tuning.detHpQ), ...lp], grid, sampleRate)
    let e = 0
    for (let i = 0; i < grid.length; i++) e += Math.pow(10, db[i] / 10) * grid[i] // log grid: weight by f
    return e
  }
  const v = detectHz === tuning.detHpFreqHz && detectHiHz >= DETECT_HI_MAX
    ? 0
    : 10 * Math.log10(energy(tuning.detHpFreqHz) / energy(detectHz, detectHiHz))
  detectCompCache.set(key, v)
  return v
}
export const RELEASE_MS_MIN = 20
export const RELEASE_MS_MAX = 150

export const ROTATOR_MODES = ['off', 'sidechain', 'inpath']
// 'preair' is the processed output WITHOUT the air makeup: the wrapper builds
// its own delta (input − output) when a pre-stage is in, and the makeup is not
// something being removed.
export const LISTEN_MODES = ['off', 'delta', 'sidechain', 'preair']

/**
 * Detector trim applied while the rotator is in circuit, so switching it does
 * not move the effective threshold.
 *
 * ⚠ IT IS MEASURED ON THE PEAK FOLLOWER'S OUTPUT, NOT ON RMS. The spec says
 * "RMS of rotated versus unrotated detector signal on pink noise", but an
 * all-pass leaves RMS unchanged by construction (it measures 0.00 dB), so an
 * RMS trim is always unity and corrects nothing. What the rotator changes is
 * crest factor, and the quantity that shifts the threshold is the level the
 * PEAK follower reads — so that is what is matched: the mean of the follower's
 * dB reading over pink noise, rotator on vs off. Measured +0.46 / +0.49 /
 * +0.56 dB at 44.1 / 48 / 96 kHz — the rotator makes the follower read HIGHER
 * on noise, not lower. Re-measured by the test suite; update it here if the
 * cascade or ballistics move.
 */
export const ROTATOR_DETECTOR_TRIM_DB = -0.5

/**
 * S REPORT (December 2026, the panel's DETECT meter): an "s" is a run where the
 * detector stands within S_RUN_FLOOR_DB of the lower of the two stages'
 * thresholds (as Amount sets them, without Sensitivity) while the voice does
 * not lead (the voice-led weight under 0.5), held across gaps shorter than
 * S_RUN_GAP_MS and kept when it lasts S_RUN_MIN_MS. It reports its peak over
 * that threshold, the deepest cut it took and the most the lisp guard held
 * back. Reasoned, not fitted; it never touches the audio.
 */
const S_RUN_FLOOR_DB = -15
const S_RUN_GAP_MS = 20
const S_RUN_MIN_MS = 10
const S_REPORT_MAX = 32

const LN10_OVER_20 = Math.LN10 / 20
const DB_PER_NEPER = 20 / Math.LN10
const FOLLOWER_FLOOR = 1e-15

// ── Macros ──────────────────────────────────────────────────────────────────

/*
 * Amount drives threshold, ratio and maximum depth together, each LINEARLY:
 *
 *   threshold  −28 → −44 dBFS      ratio  1:1 → 6:1      max depth  0 → 24 dB
 *
 * ⚠ LINEAR IN ALL THREE IS WHAT MAKES THE CUT EVEN, AND THE FIRST TWO MAPS
 * WERE NOT. The spec's power law put most of the threshold's travel in the
 * first 40 %, and a ratio linear in SLOPE (1.5:1 → 6:1 above 40 %) put most of
 * the ratio's travel in the last 20 % (2, 3, then 6:1). Measured deepest cut on
 * synthetic voice per 10 % step: −0.2, −1.0, −2.0, −2.9, −4.5, −6.4, −8.5,
 * −10.7, −13.1, −15.6 — each step bigger than the last. With these three lines
 * it is −1.5, −3.0, −4.5 … −15.6: 1.55 dB per 10 %, the same top end.
 *
 * The default stays at 40 %, which on this map cuts about twice what the
 * spec's 40 % did (−6.1 dB against −3.0 on synthetic voice) — an owner
 * decision; the old default's depth now sits at 20 %.
 * 0 % never engages: threshold 0 dBFS and depth 0.
 */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function lerp(a0, a1, t) {
  return a0 + (a1 - a0) * t
}

const BUTTER4_Q = [0.5412, 1.3066]

/**
 * How much of the lisp guard a fricative gets, 0–1, from its tilt (5–10 kHz
 * over 2–4 kHz, dB): 1 for a peaked /s/, 0 for a flat /f/ — see `tiltRelaxDb`.
 */
export function lispGuardTiltWeight(tiltDb, tuning = DE_ESSER_TUNING) {
  const { tiltFlatDb: lo, tiltPeakedDb: hi } = tuning
  return tiltDb <= lo ? 0 : tiltDb >= hi ? 1 : (tiltDb - lo) / (hi - lo)
}

/** Amount (0–1) → T_base in dBFS. 0 → 0 dBFS (off), then −28 → −44. */
export function amountToThresholdDb(amount, tuning = DE_ESSER_TUNING) {
  const a = clamp(amount, 0, 1)
  return a === 0 ? 0 : lerp(tuning.thresholdAtZeroDb, tuning.thresholdAtFullDb, a)
}

/** Amount (0–1) → D_max in dB, 0 → 24. */
export function amountToMaxDepthDb(amount, tuning = DE_ESSER_TUNING) {
  return clamp(amount, 0, 1) * tuning.maxDepthAtFullDb
}

/**
 * The file's gated RMS (dBFS) → the offset every detector level shifts by,
 * clamped. Louder file, higher thresholds.
 */
export function levelOffsetDbFor(gatedRmsDbfs, tuning = DE_ESSER_TUNING) {
  if (!Number.isFinite(gatedRmsDbfs)) return 0
  return clamp(gatedRmsDbfs - tuning.nominalLevelDbfs, -tuning.maxLevelOffsetDb, tuning.maxLevelOffsetDb)
}

/** The true compression ratio at an Amount: 1:1 → 6:1, linear. */
export function amountToCompressionRatio(amount, tuning = DE_ESSER_TUNING) {
  return lerp(tuning.compRatioAtZero, tuning.compRatioAtFull, clamp(amount, 0, 1))
}

/**
 * The gain computer's slope — dB of cut per dB over threshold — at an Amount.
 * 0 at 1:1. The gain computer takes its reciprocal (the spec's divisor).
 */
export function amountToSlope(amount, tuning = DE_ESSER_TUNING) {
  return 1 - 1 / amountToCompressionRatio(amount, tuning)
}

/*
 * Duck, the broadband stage, has its own macro: the EQ's threshold line, a
 * true ratio 1:1 → 4:1 and a max depth 0 → 12 dB, each linear.
 */
/** Duck (0–1) → T_base in dBFS; the EQ's line. */
export function duckToThresholdDb(duck, tuning = DE_ESSER_TUNING) {
  return amountToThresholdDb(duck, tuning)
}

/** Duck (0–1) → max depth, 0 → 12 dB. */
export function duckToMaxDepthDb(duck, tuning = DE_ESSER_TUNING) {
  return clamp(duck, 0, 1) * tuning.duckMaxDepthAtFullDb
}

/** Duck (0–1) → gain-computer slope; true ratio 1:1 → 4:1. */
export function duckToSlope(duck, tuning = DE_ESSER_TUNING) {
  return 1 - 1 / lerp(1, tuning.duckRatioAtFull, clamp(duck, 0, 1))
}

/** Context (0–1) → κ, Module C's modulation depth. 0 = fixed threshold. */
export function contextToKappa(context) {
  return 0.8 * clamp(context, 0, 1)
}

// ── Pure laws ───────────────────────────────────────────────────────────────

/**
 * Module B's gain computer: detector level → shelf gain, dB (≤ 0).
 *
 * `over / ratio`, capped at `maxDepthDb`, with a quadratic knee spanning
 * ±kneeDb around the threshold. The knee is not cosmetic — a hard corner is
 * exactly the threshold cliff (one sibilant clamped, the next passed) this
 * design exists to avoid. Continuous in value and slope at both knee edges.
 */
export function gainComputerDb(levelDb, thresholdDb, ratio, maxDepthDb, kneeDb) {
  const over = levelDb - thresholdDb
  if (over <= -kneeDb) return 0
  let reduction
  if (over < kneeDb) {
    const t = over + kneeDb
    reduction = (t * t) / (4 * kneeDb * ratio)
  } else {
    reduction = over / ratio
  }
  return reduction < maxDepthDb ? -reduction : -maxDepthDb
}

/**
 * Module C's threshold law: T_eff = T_base + clamp(κ·(L_lm − L_ref), 0, M).
 * The lower clamp of 0 is load-bearing — see the header.
 */
export function adaptiveThresholdDb(baseDb, lmDb, kappa, lRefDb, maxShiftDb) {
  const shift = kappa * (lmDb - lRefDb)
  return baseDb + (shift <= 0 ? 0 : shift > maxShiftDb ? maxShiftDb : shift)
}

/** Module A's sections at a sample rate. */
export function rotatorSections(sampleRate, tuning = DE_ESSER_TUNING) {
  return tuning.apFreqsHz.map((f, i) => allpass(sampleRate, f, tuning.apQs[i]))
}

/** The audio-path shelf at a gain. */
export function shelfSection(sampleRate, gainDb, tuning = DE_ESSER_TUNING) {
  return highShelf(sampleRate, tuning.shelfFreqHz, tuning.shelfQ, gainDb, 'q')
}

const IDENTITY = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 }

function bandPair(sampleRate, g, tuning) {
  return [
    shelfSection(sampleRate, g, tuning),
    highShelf(sampleRate, tuning.returnFreqHz, tuning.returnQ, -g, 'q'),
  ]
}

const COMP_DEPTHS = [1, 3, 6, 9, 12, 15]
const compTables = new Map()

/**
 * The gain multiplier that makes the band's deepest point land exactly on
 * `depthDb`. Solved by bisection once per sample rate at six depths, then
 * interpolated — a few ms at construction, nothing per sample.
 */
export function bandDepthComp(sampleRate, depthDb, tuning = DE_ESSER_TUNING) {
  const key = `${sampleRate}:${tuning.shelfFreqHz}:${tuning.shelfQ}:${tuning.returnFreqHz}:${tuning.returnQ}`
  let table = compTables.get(key)
  if (!table) {
    const top = 0.49 * sampleRate
    const grid = Array.from({ length: 240 }, (_, i) => 2000 * Math.pow(top / 2000, i / 239))
    table = COMP_DEPTHS.map(d => {
      let lo = 1, hi = 2.5
      for (let it = 0; it < 30; it++) {
        const c = (lo + hi) / 2
        const deepest = Math.min(...magnitudeResponseDb(bandPair(sampleRate, -d * c, tuning), grid, sampleRate))
        if (deepest > -d) lo = c
        else hi = c
      }
      return (lo + hi) / 2
    })
    compTables.set(key, table)
  }
  const d = Math.abs(depthDb)
  if (d <= COMP_DEPTHS[0]) return table[0]
  for (let i = 1; i < COMP_DEPTHS.length; i++) {
    if (d <= COMP_DEPTHS[i]) {
      const t = (d - COMP_DEPTHS[i - 1]) / (COMP_DEPTHS[i] - COMP_DEPTHS[i - 1])
      return table[i - 1] + t * (table[i] - table[i - 1])
    }
  }
  return table[table.length - 1]
}

/** Sections in the audio path, whatever the shape. */
export const AUDIO_SECTIONS = 4

/**
 * The audio path's sections at a gain — shared with the panel's curve
 * display. 'shelf' is the spec's single shelf (the rest exact identities).
 * 'band' is TWO identical shelf/return pairs, each carrying half the depth.
 *
 * ⚠ TWO HALF-DEPTH PAIRS, NOT ONE, because one pair cannot dig deep. Its two
 * shelves are only 1.3 octaves apart, so past ~15 dB the cut can only deepen
 * by spreading upward: asked for 24 dB, one pair topped out at −19.3 and cut
 * 16 kHz by 14 dB — the air the band exists to keep. Responses in dB add when
 * sections cascade, so two −12 dB pairs are exactly a −24 dB band with the
 * −12 dB pair's shape: 16 kHz −0.6 dB at 44.1 kHz. At 3–6 dB the two agree
 * with the single pair to 0.1 dB. At 0 dB every section is an exact identity.
 */
export function softenerSections(sampleRate, gainDb, shape = 'band', tuning = DE_ESSER_TUNING) {
  if (shape !== 'band') return [shelfSection(sampleRate, gainDb, tuning), IDENTITY, IDENTITY, IDENTITY]
  const half = gainDb / 2
  const pair = bandPair(sampleRate, half * bandDepthComp(sampleRate, half, tuning), tuning)
  return [pair[0], pair[1], pair[0], pair[1]]
}

/**
 * Worst-case rotator group delay above 3 kHz, in ms. The spec's hard budget
 * is 2 ms — past it percussive content acquires a metallic ring.
 */
export function rotatorMaxGroupDelayMs(sampleRate, tuning = DE_ESSER_TUNING) {
  const sections = rotatorSections(sampleRate, tuning)
  const top = Math.min(20000, 0.45 * sampleRate)
  let worst = 0
  for (let i = 0; i <= 96; i++) {
    const f = 3000 * Math.pow(top / 3000, i / 96)
    worst = Math.max(worst, groupDelaySeconds(sections, f, sampleRate) * 1000)
  }
  return worst
}

// ── Small stateful blocks ───────────────────────────────────────────────────

/** One biquad section, direct form II transposed, explicit state. */
export class Biquad {
  constructor(c) {
    this.set(c)
    this.z1 = 0
    this.z2 = 0
  }

  set(c) {
    this.b0 = c.b0
    this.b1 = c.b1
    this.b2 = c.b2
    this.a1 = c.a1
    this.a2 = c.a2
  }

  tick(x) {
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b2 * x - this.a2 * y
    return y
  }

  flushDenormals() {
    if (Math.abs(this.z1) < DENORMAL_FLOOR && Math.abs(this.z2) < DENORMAL_FLOOR) {
      this.z1 = 0
      this.z2 = 0
    }
  }
}

/**
 * Asymmetric one-pole follower. Attack while the input exceeds the state,
 * release otherwise — the spec's peak follower on |x|, and (fed x²) its
 * low/mid RMS follower.
 */
export class Follower {
  constructor(sampleRate, attackMs, releaseMs) {
    this.attack = riseCoeff(attackMs, sampleRate)
    this.release = riseCoeff(releaseMs, sampleRate)
    this.value = 0
  }

  tick(x) {
    const y = this.value
    let v = y + (x > y ? this.attack : this.release) * (x - y)
    if (v < FOLLOWER_FLOOR) v = 0
    this.value = v
    return v
  }
}

/** Linear ramp toward a target over a fixed number of samples. */
class Ramp {
  constructor(value, samples) {
    this.value = value
    this.target = value
    this.step = 0
    this.remaining = 0
    this.samples = Math.max(1, Math.round(samples))
  }

  set(target, immediate) {
    this.target = target
    if (immediate) {
      this.value = target
      this.remaining = 0
      return
    }
    this.remaining = this.samples
    this.step = (target - this.value) / this.samples
  }

  tick() {
    if (this.remaining > 0) {
      this.value += this.step
      if (--this.remaining === 0) this.value = this.target
    }
    return this.value
  }
}

// ── Kernel ──────────────────────────────────────────────────────────────────

export class DeEsserKernel {
  constructor(sampleRate, tuning = DE_ESSER_TUNING) {
    this.sampleRate = sampleRate
    this.tuning = tuning

    const gd = rotatorMaxGroupDelayMs(sampleRate, tuning)
    if (gd >= tuning.maxGroupDelayMs) {
      throw new Error(`De-Esser: rotator group delay ${gd.toFixed(3)} ms exceeds ${tuning.maxGroupDelayMs} ms`)
    }

    this.rotatorCoeffs = rotatorSections(sampleRate, tuning)
    this.detHpCoeffs = highpass(sampleRate, tuning.detHpFreqHz, tuning.detHpQ)
    this.lmHpCoeffs = highpass(sampleRate, tuning.lmLowHz, tuning.lmQ)
    this.lmLpCoeffs = lowpass(sampleRate, tuning.lmHighHz, tuning.lmQ)
    const tiltTop = Math.min(tuning.tiltHfHiHz, 0.45 * sampleRate)
    // 4th-order Butterworth edges (two sections each). ⚠ ONE SECTION PER EDGE
    // IS TOO SHALLOW: the "s"'s own 5–10 kHz energy leaks into the 2–4 kHz band
    // and its tilt read +11 against +20 here, into the range an "F" reads.
    const band = (lo, hi) => [
      ...BUTTER4_Q.map(q => highpass(sampleRate, lo, q)),
      ...BUTTER4_Q.map(q => lowpass(sampleRate, hi, q)),
    ]
    this.tiltMidCoeffs = band(tuning.tiltMidLoHz, tuning.tiltMidHiHz)
    this.tiltHfCoeffs = band(tuning.tiltHfLoHz, tiltTop)
    this.channels = []

    // Stereo is linked: one detector reading drives one shelf gain on every
    // channel, so the image does not wander on a sibilant panned off-centre.
    this.hfEnv = new Follower(sampleRate, tuning.attackMs, DE_ESSER_KERNEL_DEFAULTS.releaseMs)
    this.relSlow = this.hfEnv.release
    this.relVowel = riseCoeff(tuning.vowelReleaseMs, sampleRate)
    this.voiceEnv = new Follower(sampleRate, tuning.voicedAttackMs, tuning.voicedDecayMs)
    this.lmEnv = new Follower(sampleRate, tuning.lmAttackMs, tuning.lmReleaseMs)
    this.voiceLevel = new Follower(sampleRate, tuning.voiceAttackMs, tuning.voiceHoldMs)
    this.tiltMid = new Follower(sampleRate, tuning.tiltAttackMs, tuning.tiltReleaseMs)
    this.tiltHf = new Follower(sampleRate, tuning.tiltAttackMs, tuning.tiltReleaseMs)
    // Voice-led cue (voiceLed* in the tuning) and the Duck's own detector.
    this.hfFast = new Follower(sampleRate, 1, 5)
    this.hfDuck = new Follower(sampleRate, tuning.attackMs, DE_ESSER_KERNEL_DEFAULTS.releaseMs)
    this.relDuckVowel = tuning.duckVowelReleaseMs == null ? null : riseCoeff(tuning.duckVowelReleaseMs, sampleRate)
    // Activity scope, one point per process() call (see readScope): the input
    // peak, the peak after Duck and EQ (before Air), how many dB the lisp guard
    // held back.
    this.scopeIn = 0
    this.scopeOut = 0
    this.scopeHeld = 0
    this.gainSmooth = riseCoeff(tuning.gainSmoothMs, sampleRate)
    this.bbSmooth = riseCoeff(tuning.broadbandSmoothMs, sampleRate)
    this.bbGainDb = 0
    this.levelOffsetDb = 0
    this.shelfGainDb = 0

    const rampSamples = (tuning.macroRampMs / 1000) * sampleRate
    this.tBase = new Ramp(0, rampSamples)
    this.dMax = new Ramp(0, rampSamples)
    this.kappa = new Ramp(0, rampSamples)
    // The SLOPE is ramped, not the divisor: 1:1 is a divisor of ∞, and a
    // linear ramp through ∞ is NaN.
    this.slope = new Ramp(0, rampSamples)
    this.duckBase = new Ramp(0, rampSamples)
    this.duckMax = new Ramp(0, rampSamples)
    this.duckSlope = new Ramp(0, rampSamples)
    // 0 → dry into the detector / audio path, 1 → rotated. Ramped so a mode
    // switch mid-playback crossfades instead of stepping phase (a click).
    this.detRot = new Ramp(0, rampSamples)
    this.pathRot = new Ramp(0, rampSamples)
    this.rotTrim = Math.exp(ROTATOR_DETECTOR_TRIM_DB * LN10_OVER_20)
    this.detectHz = tuning.detHpFreqHz
    this.detectHiHz = DETECT_HI_MAX
    // The detector's low-pass. Out of the circuit (and never ticked) at the top
    // of its range; its coefficients only matter once a corner is set.
    this.detLpOn = false
    this.detLpCoeffs = lowpass(sampleRate, 0.45 * sampleRate, tuning.detHpQ)
    this.detGain = 1

    // Audio-path coefficients, AUDIO_SECTIONS × 5: `cur` is what the last
    // chunk ended on.
    this.coeffCur = new Float64Array(AUDIO_SECTIONS * 5)
    this.coeffNext = new Float64Array(AUDIO_SECTIONS * 5)
    this.shape = 'band'
    this.bandTuning = tuning
    this.writeShelf(this.coeffCur, 0)
    const chunk = tuning.coeffUpdateSamples
    this.gainBuf = new Float64Array(chunk)
    // Duck gain per sample, linear; all 1 while Duck is 0.
    this.bbBuf = new Float64Array(chunk).fill(1)

    // Air makeup: a static cascade after the dynamic cut. Coefficients step on
    // a change, as Air Boost's do.
    this.air = new BiquadCascade(AIR_BANDS.length, 2)
    this.airDb = 0
    this.airVoiced = true
    this.airSmooth = riseCoeff(tuning.airVoicedSmoothMs, sampleRate)
    this.airDrop = riseCoeff(tuning.airVoicedDropMs, sampleRate)
    this.airW = 0
    // Per-sample weight for the block and a scratch copy for the lifted path;
    // grown on demand, since offline renders hand in blocks larger than 128.
    this.airWBuf = new Float64Array(0)
    this.airTmp = new Float32Array(0)


    this.listen = 'off'
    // GUARD TAP (December 2026): the De-Esser's EVENT stage runs this kernel as
    // its lisp guard, so the Guard knob means the same thing in both modes.
    // With `guardTap` set, every sample writes the guard's allowance — how
    // many dB a cut may take there, hfDb − voiceDb − floor (unclamped) — and
    // `detectOnly` skips the audio path and Air (outputs untouched). Both off
    // by default: nothing else reads them, and the render is unchanged.
    this.guardTap = null
    this.detectOnly = false
    this.meterPeriod = Math.max(1, Math.round(sampleRate / tuning.meterHz))
    this.meterCount = 0
    this.meterMaxReduction = 0
    this.meterMaxBroadband = 0
    this.lastThresholdLiftDb = 0
    this.sensDb = 0
    // The panel's DETECT display: the detector's reading and the threshold it
    // is compared with, both in dB relative to detRefDb (the threshold Amount
    // sets before the voice moves it and before Sensitivity) — see takeMeter.
    this.detRefDb = null
    this.detMax = -Infinity
    this.detThr = 0
    this.detLastThr = 0
    this.sRun = null
    this.sReady = []
    this.sGapN = Math.max(1, Math.round(S_RUN_GAP_MS * sampleRate / 1000))
    this.sMinN = Math.max(1, Math.round(S_RUN_MIN_MS * sampleRate / 1000))

    this.params = { ...DE_ESSER_KERNEL_DEFAULTS }
    this.setParams({}, true)
  }

  /**
   * Merge a partial update. Macro changes ramp over `macroRampMs` so a
   * dragged slider does not click; `immediate` is for construction, where the
   * offline render must start on its settings rather than ramp into them.
   */
  setParams(partial, immediate = false) {
    const p = { ...this.params, ...partial }
    if (!ROTATOR_MODES.includes(p.rotator)) p.rotator = DE_ESSER_KERNEL_DEFAULTS.rotator
    if (!SHAPES.includes(p.shape)) p.shape = DE_ESSER_KERNEL_DEFAULTS.shape
    this.params = p
    // Release and shape need no ramp: a release change alters a rate, not a
    // level, and a shape change lands through the per-chunk coefficient
    // interpolation like any other gain move.
    this.relSlow = riseCoeff(clamp(p.releaseMs, RELEASE_MS_MIN, RELEASE_MS_MAX), this.sampleRate)
    const detectHz = clamp(Number(p.detectHz) || this.tuning.detHpFreqHz, DETECT_HZ_MIN, DETECT_HZ_MAX)
    // The high corner is never nearer the low one than DETECT_MIN_RATIO, and at
    // the top of its range the low-pass is out altogether.
    const hiRaw = clamp(Number(p.detectHiHz) || DETECT_HI_MAX, DETECT_HI_MIN, DETECT_HI_MAX)
    const detectHiHz = hiRaw >= DETECT_HI_MAX ? DETECT_HI_MAX : Math.max(hiRaw, detectHz * DETECT_MIN_RATIO)
    if (detectHz !== this.detectHz) {
      this.detectHz = detectHz
      this.detHpCoeffs = highpass(this.sampleRate, detectHz, this.tuning.detHpQ)
      for (const c of this.channels) c.detHp.set(this.detHpCoeffs)
    }
    if (detectHiHz !== this.detectHiHz) {
      const on = detectHiHz < DETECT_HI_MAX
      if (on) {
        this.detLpCoeffs = lowpass(this.sampleRate, detectHiHz, this.tuning.detHpQ)
        for (const c of this.channels) {
          c.detLp.set(this.detLpCoeffs)
          // Coming in from out of circuit: start from rest, not stale state.
          if (!this.detLpOn) { c.detLp.z1 = 0; c.detLp.z2 = 0 }
        }
      }
      this.detLpOn = on
      this.detectHiHz = detectHiHz
    }
    this.detGain = Math.pow(10, detectCompDb(this.sampleRate, this.detectHz, this.tuning, this.detectHiHz) / 20)
    this.vowelRelease = !!p.vowelRelease
    this.lispGuard = !!p.lispGuard
    this.guardFloorDb = Number.isFinite(p.lispGuardFloorDb) ? p.lispGuardFloorDb : this.tuning.lispGuardFloorDb
    const bandHz = clamp(Number(p.bandHz) || this.tuning.shelfFreqHz, BAND_HZ_MIN, BAND_HZ_MAX)
    // bandDepthComp caches per corner, so a move costs one solve.
    if (bandHz !== this.bandTuning.shelfFreqHz) this.bandTuning = bandTuningFor(bandHz, this.tuning)
    this.shape = p.shape
    if (immediate) this.writeShelf(this.coeffCur, this.shelfGainDb)
    const off = clamp(Number(p.levelOffsetDb) || 0, -this.tuning.maxLevelOffsetDb, this.tuning.maxLevelOffsetDb)
    this.levelOffsetDb = off
    // Sensitivity shifts both macro thresholds down; it is not a level, so the
    // voiced floor and Module C's reference (which read levelOffsetDb) stay put.
    const sens = clamp(Number(p.sensitivityDb) || 0, -SENSITIVITY_MAX_DB, SENSITIVITY_MAX_DB)
    this.sensDb = sens
    // 0 % still means "never engages", whatever the file's level.
    this.tBase.set(p.amount > 0 ? amountToThresholdDb(p.amount, this.tuning) + off - sens : 0, immediate)
    this.dMax.set(amountToMaxDepthDb(p.amount, this.tuning), immediate)
    this.kappa.set(contextToKappa(p.context), immediate)
    this.slope.set(amountToSlope(p.amount, this.tuning), immediate)
    const duck = clamp(Number(p.duck) || 0, 0, 1)
    this.duckBase.set(duck > 0 ? duckToThresholdDb(duck, this.tuning) + off - sens : 0, immediate)
    const refEq = p.amount > 0 ? amountToThresholdDb(p.amount, this.tuning) + off : Infinity
    const refDuck = duck > 0 ? duckToThresholdDb(duck, this.tuning) + off : Infinity
    this.detRefDb = Math.min(refEq, refDuck) === Infinity ? null : Math.min(refEq, refDuck)
    this.duckMax.set(duckToMaxDepthDb(duck, this.tuning), immediate)
    this.duckSlope.set(duckToSlope(duck, this.tuning), immediate)
    this.detRot.set(p.rotator === 'off' ? 0 : 1, immediate)
    this.pathRot.set(p.rotator === 'inpath' ? 1 : 0, immediate)
    this.airVoiced = p.airMode !== 'static'
    const air = clamp(Number(p.airDb) || 0, 0, AIR_TOTAL_MAX_DB)
    if (air !== this.airDb) {
      // Coming up from 0 the cascade has been idle; start it from rest rather
      // than on state left over from the last time it ran.
      if (this.airDb === 0) this.air.reset()
      this.airDb = air
      if (air > 0) this.air.setSections(airBandSections(this.sampleRate, air))
    }
  }

  /** Monitor tap. Deliberately not a param: the apply path must never see it. */
  setListen(mode) {
    this.listen = LISTEN_MODES.includes(mode) ? mode : 'off'
  }

  writeShelf(dst, gainDb) {
    // Snap near-zero gain to exactly zero, where each shelf's numerator and
    // denominator are identical and the filter is an exact identity.
    const secs = softenerSections(this.sampleRate, Math.abs(gainDb) < 1e-4 ? 0 : gainDb, this.shape, this.bandTuning)
    for (let k = 0; k < AUDIO_SECTIONS; k++) {
      const c = secs[k]
      const o = k * 5
      dst[o] = c.b0
      dst[o + 1] = c.b1
      dst[o + 2] = c.b2
      dst[o + 3] = c.a1
      dst[o + 4] = c.a2
    }
  }

  ensureChannels(n) {
    while (this.channels.length < n) {
      this.channels.push({
        rot: this.rotatorCoeffs.map(c => new Biquad(c)),
        detHp: new Biquad(this.detHpCoeffs),
        detLp: new Biquad(this.detLpCoeffs),
        lmHp: new Biquad(this.lmHpCoeffs),
        lmLp: new Biquad(this.lmLpCoeffs),
        tiltMid: this.tiltMidCoeffs.map(c => new Biquad(c)),
        tiltHf: this.tiltHfCoeffs.map(c => new Biquad(c)),
        z: new Float64Array(AUDIO_SECTIONS * 2), // z1, z2 per audio-path section
        work: new Float64Array(this.tuning.coeffUpdateSamples),
        // Per-chunk scratch: shelf input and detector signal.
        pathBuf: new Float64Array(this.tuning.coeffUpdateSamples),
        detBuf: new Float64Array(this.tuning.coeffUpdateSamples),
      })
    }
  }

  /**
   * Process one block.
   *
   * @param {Float32Array[]} inputChannels
   * @param {Float32Array[]} outputChannels
   * @param {number} n
   * @param {Float32Array} [gainOut] optional per-sample shelf gain (dB) sink
   */
  process(inputChannels, outputChannels, n, gainOut) {
    const nIn = inputChannels.length
    const nOut = outputChannels.length
    if (nIn === 0 || n === 0) {
      for (let ch = 0; ch < nOut; ch++) outputChannels[ch].fill(0, 0, n)
      return
    }
    this.ensureChannels(nOut)

    const { tuning } = this
    const chunk = tuning.coeffUpdateSamples
    const chans = this.channels
    const gainBuf = this.gainBuf
    const cur = this.coeffCur
    const next = this.coeffNext
    const airVoiced = this.airDb > 0 && this.airVoiced && this.listen === 'off'
    if (airVoiced && this.airWBuf.length < n) this.airWBuf = new Float64Array(n)
    let scIn = 0
    let scOut = 0
    let scHeld = 0

    for (let off = 0; off < n; off += chunk) {
      const len = Math.min(chunk, n - off)

      let bbAny = false
      // ── Detection, per sample ───────────────────────────────────────────
      for (let i = 0; i < len; i++) {
        const detRot = this.detRot.tick()
        const pathRot = this.pathRot.tick()
        let peak = 0
        let energy = 0
        let midE = 0
        let hfE = 0
        let detE = 0
        for (let ch = 0; ch < nOut; ch++) {
          const s = chans[ch]
          const x = inputChannels[ch < nIn ? ch : nIn - 1][off + i]
          if (x > scIn) scIn = x
          else if (-x > scIn) scIn = -x
          // The rotator always runs so its state is warm when switched in.
          let r = x
          for (let k = 0; k < s.rot.length; k++) r = s.rot[k].tick(r)
          const hp = s.detHp.tick(x + detRot * (r - x))
          const det = this.detLpOn ? s.detLp.tick(hp) : hp
          const lm = s.lmLp.tick(s.lmHp.tick(x))
          s.detBuf[i] = det
          s.pathBuf[i] = x + pathRot * (r - x)
          const a = det < 0 ? -det : det
          if (a > peak) peak = a
          detE += det * det
          energy += lm * lm
          // Always runs, like the rotator, so it is warm when the guard is
          // switched in mid-playback rather than reading "flat" for a moment.
          let m = x
          let h = x
          for (let k = 0; k < 4; k++) {
            m = s.tiltMid[k].tick(m)
            h = s.tiltHf[k].tick(h)
          }
          midE += m * m
          hfE += h * h
        }

        const trim = 1 + detRot * (this.rotTrim - 1)
        const lmNow = energy / nOut
        const voice = this.voiceEnv.tick(lmNow)
        let release = this.relSlow
        let wv = 0
        if (this.vowelRelease || airVoiced || this.lispGuard) {
          const voiceDb = voice > 0 ? 10 * Math.log10(voice) : -300
          const hfPrev = this.hfEnv.value
          const hfPrevDb = hfPrev > 0 ? Math.log(hfPrev) * DB_PER_NEPER : -300
          // A soft crossover rather than a switch: a hard threshold on two
          // rippling envelopes flips at a sample-rate-dependent instant, and
          // measured 0.35 dB apart at 96 kHz; blended over 6 dB it is 0.10.
          const over = Math.min(voiceDb - (tuning.voicedFloorDb + this.levelOffsetDb), voiceDb - hfPrevDb - tuning.voicedMarginDb)
          wv = over <= -3 ? 0 : over >= 3 ? 1 : (over + 3) / 6
          if (this.vowelRelease) release = this.relSlow + wv * (this.relVowel - this.relSlow)
        }
        if (airVoiced) {
          this.airW += (wv - this.airW) * (wv < this.airW ? this.airDrop : this.airSmooth)
          this.airWBuf[off + i] = this.airW
        }
        this.hfEnv.release = release
        const detIn = peak * trim * this.detGain
        const hf = this.hfEnv.tick(detIn)
        // Voice-led weight: fast low/mid over fast top band (voiceLed*).
        const hfFastE = this.hfFast.tick((detE / nOut) * trim * trim * this.detGain * this.detGain)
        let wl = 0
        if (voice > 0) {
          const ledDb = hfFastE > 0 ? 10 * Math.log10(voice / hfFastE) : 300
          const lo = tuning.voiceLedLoDb
          const hi = tuning.voiceLedHiDb
          wl = ledDb <= lo ? 0 : ledDb >= hi ? 1 : (ledDb - lo) / (hi - lo)
        }
        // The Duck's detector: the same input and attack, its release dropping
        // to duckVowelReleaseMs where the voice leads (see the tuning).
        let hfDuckDb = 0
        if (this.relDuckVowel !== null) {
          this.hfDuck.release = release + wl * (this.relDuckVowel > release ? this.relDuckVowel - release : 0)
          const hd = this.hfDuck.tick(detIn)
          hfDuckDb = hd > 0 ? Math.log(hd) * DB_PER_NEPER : -300
        }
        const lmEnergy = this.lmEnv.tick(lmNow)
        const voiceE = this.voiceLevel.tick(lmNow)
        const tiltM = this.tiltMid.tick(midE / nOut)
        const tiltH = this.tiltHf.tick(hfE / nOut)
        const hfDb = hf > 0 ? Math.log(hf) * DB_PER_NEPER : -300
        const lmDb = lmEnergy > 0 ? 10 * Math.log10(lmEnergy) : -300

        const base = this.tBase.tick()
        const kappa = this.kappa.tick()
        const lRef = tuning.lRefDb + this.levelOffsetDb
        const tEff = adaptiveThresholdDb(base, lmDb, kappa, lRef, tuning.maxShiftDb)
        const slope = this.slope.tick()
        const dMax = this.dMax.tick()
        const dBase = this.duckBase.tick()
        const dSlope = this.duckSlope.tick()
        const dDepth = this.duckMax.tick()

        // Lisp guard floor, per sample: tilt-scaled, full on voiced samples.
        // Shared by both stages — each is capped against the same held voice.
        let voiceDb = 0
        let floor = 0
        if (this.lispGuard) {
          voiceDb = voiceE > 0 ? 10 * Math.log10(voiceE) : -300
          const tiltDb = tiltM > 0 && tiltH > 0 ? 10 * Math.log10(tiltH / tiltM) : tiltH > 0 ? 99 : 0
          const wt = lispGuardTiltWeight(tiltDb, tuning)
          floor = this.guardFloorDb - (1 - (wt > wv ? wt : wv)) * tuning.tiltRelaxDb
        }
        if (this.guardTap) this.guardTap[off + i] = this.lispGuard ? hfDb - voiceDb - floor : 300

        // ── Stage 1: Duck — the whole signal turned down, shape intact ─────
        // ⚠ THE GUARD ALSO REMOVES MOST RELEASE CARRYOVER, BY CONSTRUCTION:
        // when the next vowel starts the voice level jumps, the "s" no longer
        // clears the floor, and the cap drops to zero.

        let duckTarget = 0
        let duckHeld = 0
        let tDuck = Infinity
        if (dSlope > 0) {
          tDuck = adaptiveThresholdDb(dBase, lmDb, kappa, lRef, tuning.maxShiftDb)
          const hfD = this.relDuckVowel !== null ? hfDuckDb : hfDb
          duckTarget = gainComputerDb(hfD, tDuck, 1 / dSlope, dDepth, tuning.kneeDb)
          if (this.lispGuard && duckTarget < 0) {
            const allowed = hfD - voiceDb - floor
            const cap = allowed > 0 ? allowed : 0
            if (duckTarget < -cap) {
              duckHeld = -cap - duckTarget
              duckTarget = -cap
            }
          }
        }
        if (duckTarget !== 0 || this.bbGainDb !== 0) {
          this.bbGainDb += (duckTarget - this.bbGainDb) * this.bbSmooth
          // Snap the tail to exactly 0 so Duck settles back onto the
          // untouched path rather than a gain of 0.99999999.
          if (duckTarget === 0 && this.bbGainDb > -1e-6) this.bbGainDb = 0
          bbAny = true
        }
        const duckLin = this.bbGainDb === 0 ? 1 : Math.exp(this.bbGainDb * LN10_OVER_20)
        this.bbBuf[i] = duckLin
        if (-this.bbGainDb > this.meterMaxBroadband) this.meterMaxBroadband = -this.bbGainDb

        // ── Stage 2: EQ — the band cut, on what the duck left ──────────────
        // Its detector hears the ducked "s": the duck is broadband, so what the
        // EQ's detector reads is the input detector level plus this sample's
        // duck gain, in dB. ⚠ NOT A SECOND FOLLOWER ON THE DUCKED SIGNAL — that
        // was built first, and its 40 ms release lagged a deepening duck, so the
        // EQ read the "s" as hotter than it was and the guard let the two
        // stages together reach −9.8 dB where it should hold ~−5.
        const hfEqDb = hfDb + this.bbGainDb
        let target = slope > 0 ? gainComputerDb(hfEqDb, tEff, 1 / slope, dMax, tuning.kneeDb) : 0
        let eqHeld = 0
        if (this.lispGuard && target < 0) {
          // Read post-duck, so the guard caps the TOTAL of both stages.
          const allowed = hfEqDb - voiceDb - floor
          const cap = allowed > 0 ? allowed : 0
          if (target < -cap) {
            eqHeld = -cap - target
            if (duckHeld + eqHeld > scHeld) scHeld = duckHeld + eqHeld
            target = -cap
          }
        }
        if (duckHeld > scHeld) scHeld = duckHeld
        this.shelfGainDb += (target - this.shelfGainDb) * this.gainSmooth
        gainBuf[i] = this.shelfGainDb
        this.lastThresholdLiftDb = tEff - base
        if (gainOut) gainOut[off + i] = this.shelfGainDb + this.bbGainDb
        if (-this.shelfGainDb > this.meterMaxReduction) this.meterMaxReduction = -this.shelfGainDb

        // ── S report (never touches the audio; see S_RUN_FLOOR_DB) ─────────
        const tLow = Math.min(slope > 0 ? tEff : Infinity, tDuck)
        if (tLow !== Infinity) {
          this.detLastThr = tLow
          if (hfDb > this.detMax) { this.detMax = hfDb; this.detThr = tLow }
        }
        if (tLow !== Infinity || this.sRun) {
          const over = tLow === Infinity ? -300 : hfDb - (tLow + this.sensDb)
          const r = this.sRun
          if (over > S_RUN_FLOOR_DB && wl < 0.5) {
            const cut = -(this.shelfGainDb + this.bbGainDb)
            const held = duckHeld + eqHeld
            if (!r) this.sRun = { over, cut, held, lvl: hfDb, len: 1, gap: 0 }
            else {
              if (over > r.over) { r.over = over; r.lvl = hfDb }
              if (cut > r.cut) r.cut = cut
              if (held > r.held) r.held = held
              r.len += r.gap + 1
              r.gap = 0
            }
          } else if (r && ++r.gap >= this.sGapN) {
            if (r.len >= this.sMinN) {
              this.sReady.push(r.over, r.cut > 0 ? r.cut : 0, r.held, this.detRefDb == null ? r.over : r.lvl - this.detRefDb)
              if (this.sReady.length > 4 * S_REPORT_MAX) this.sReady.splice(0, 4)
            }
            this.sRun = null
          }
        }
      }

      if (this.detectOnly) {
        for (let ch = 0; ch < nOut; ch++) {
          const s = chans[ch]
          for (const bq of s.rot) bq.flushDenormals()
          s.detHp.flushDenormals()
          if (this.detLpOn) s.detLp.flushDenormals()
          s.lmHp.flushDenormals()
          s.lmLp.flushDenormals()
        }
        continue
      }

      // ── Audio path: one shelf, coefficients interpolated over the chunk ─
      // Recomputing every sample costs a cos and a sin for nothing audible;
      // every `chunk` samples is ≥ 2.7 kHz at 44.1 kHz, far above any movement
      // the 0.5 ms smoothed gain can make. Interpolating coefficients across
      // the chunk (rather than stepping them) is what keeps it zipper-free.
      this.writeShelf(next, gainBuf[len - 1])
      const listen = this.listen
      const inv = 1 / len

      for (let ch = 0; ch < nOut; ch++) {
        const s = chans[ch]
        const out = outputChannels[ch]
        const z = s.z
        const w = s.work
        for (let i = 0; i < len; i++) w[i] = s.pathBuf[i]
        for (let k = 0; k < AUDIO_SECTIONS; k++) {
          const o = k * 5
          const d0 = (next[o] - cur[o]) * inv
          const d1 = (next[o + 1] - cur[o + 1]) * inv
          const d2 = (next[o + 2] - cur[o + 2]) * inv
          const d3 = (next[o + 3] - cur[o + 3]) * inv
          const d4 = (next[o + 4] - cur[o + 4]) * inv
          let b0 = cur[o], b1 = cur[o + 1], b2 = cur[o + 2], a1 = cur[o + 3], a2 = cur[o + 4]
          let z1 = z[2 * k], z2 = z[2 * k + 1]
          for (let i = 0; i < len; i++) {
            b0 += d0; b1 += d1; b2 += d2; a1 += d3; a2 += d4
            const x = w[i]
            const y = b0 * x + z1
            z1 = b1 * x - a1 * y + z2
            z2 = b2 * x - a2 * y
            w[i] = y
          }
          if (Math.abs(z1) < DENORMAL_FLOOR && Math.abs(z2) < DENORMAL_FLOOR) {
            z1 = 0
            z2 = 0
          }
          z[2 * k] = z1
          z[2 * k + 1] = z2
        }
        if (bbAny) {
          const bb = this.bbBuf
          for (let i = 0; i < len; i++) w[i] *= bb[i]
        }
        for (let i = 0; i < len; i++) {
          const a = w[i] < 0 ? -w[i] : w[i]
          if (a > scOut) scOut = a
        }
        if (listen === 'off' || listen === 'preair') {
          for (let i = 0; i < len; i++) out[off + i] = w[i]
        } else if (listen === 'delta') {
          for (let i = 0; i < len; i++) out[off + i] = s.pathBuf[i] - w[i]
        } else {
          for (let i = 0; i < len; i++) out[off + i] = s.detBuf[i]
        }
        for (const bq of s.rot) bq.flushDenormals()
        s.detHp.flushDenormals()
        if (this.detLpOn) s.detLp.flushDenormals()
        s.lmHp.flushDenormals()
        s.lmLp.flushDenormals()
      }
      cur.set(next)
    }

    // Air makeup, after the cut, on the whole block. Only on the processed
    // output: delta is what is REMOVED, and the makeup is not removed.
    if (this.airDb > 0 && this.listen === 'off' && !this.detectOnly) {
      this.air.ensureChannels(nOut)
      if (airVoiced) {
        // Parallel: out + w·(lifted − out). The lift is linear, so a partial
        // weight is a partial lift (1 + w·(H − 1)), not a comb against itself.
        // The cascade runs on every sample, so its state is never stale when
        // the next vowel starts.
        if (this.airTmp.length < n) this.airTmp = new Float32Array(n)
        const t = this.airTmp
        const wb = this.airWBuf
        for (let ch = 0; ch < nOut; ch++) {
          const out = outputChannels[ch]
          this.air.process(out, t, n, ch)
          for (let i = 0; i < n; i++) out[i] += wb[i] * (t[i] - out[i])
        }
      } else {
        for (let ch = 0; ch < nOut; ch++) this.air.process(outputChannels[ch], outputChannels[ch], n, ch)
      }
    } else {
      this.airW = 0
    }

    this.scopeIn = scIn
    this.scopeOut = scOut
    this.scopeHeld = scHeld
    this.meterCount += n
  }

  /**
   * The "s" sounds ended since the last call, flat [over, cut, held, lvl, …] dB
   * (lvl: the detector's peak on the DETECT display's axis, re detRefDb), or null.
   */
  takeS() {
    if (!this.sReady.length) return null
    const r = this.sReady
    this.sReady = []
    return r
  }

  /**
   * Metering snapshot, at most every `meterPeriod` samples; null otherwise.
   * Reports the MAX reduction since the last snapshot, so a brief sibilant
   * that lands between two UI frames is not lost.
   */
  takeMeter() {
    if (this.meterCount < this.meterPeriod) return null
    this.meterCount = 0
    const m = {
      reductionDb: this.meterMaxReduction,
      broadbandDb: this.meterMaxBroadband,
      thresholdLiftDb: this.lastThresholdLiftDb,
      // The "s" sounds ended since the last snapshot, flat [over, cut, held, …]
      // (see S_RUN_FLOOR_DB), or null.
      s: this.takeS(),
      // The DETECT display: the detector's loudest reading since the last
      // snapshot and the threshold it met then, dB re detRefDb; sib is always
      // true here (CLASSIC cuts whatever crosses). Null with both stages off.
      det: this.detRefDb == null ? null : {
        lvl: Number.isFinite(this.detMax) ? this.detMax - this.detRefDb : -300,
        thr: (Number.isFinite(this.detMax) ? this.detThr : this.detLastThr) - this.detRefDb,
        sib: true,
      },
      // The Air lamp (0–1: the voicing weight in VOICED mode, 1 in STATIC, 0
      // with Air off).
      air: this.airDb > 0 && this.listen === 'off' ? (this.airVoiced ? this.airW : 1) : 0,
    }
    this.meterMaxReduction = 0
    this.meterMaxBroadband = 0
    this.detMax = -Infinity
    return m
  }
}

/**
 * One-shot offline convenience: process a whole buffer through a fresh kernel.
 * Used by tests and scripts; the app renders through an OfflineAudioContext
 * running the worklet so preview and apply share one code path.
 *
 * `recordGain` returns the per-sample shelf gain in dB alongside the audio,
 * which is what the gain-reduction histogram check reads.
 */
export function processDeEsserBuffer(channelData, sampleRate, params = {}, { recordGain = false, listen = 'off', tuning } = {}) {
  const kernel = new DeEsserKernel(sampleRate, tuning)
  kernel.setParams(params, true)
  kernel.setListen(listen)

  const n = channelData[0].length
  const output = channelData.map(() => new Float32Array(n))
  const gain = recordGain ? new Float32Array(n) : null
  const BLOCK = 128
  for (let off = 0; off < n; off += BLOCK) {
    const len = Math.min(BLOCK, n - off)
    kernel.process(
      channelData.map(c => c.subarray(off, off + len)),
      output.map(c => c.subarray(off, off + len)),
      len,
      gain ? gain.subarray(off, off + len) : undefined,
    )
  }
  return { channelData: output, gainDb: gain }
}

/**
 * Envelope memory is the 500 ms voice-level hold (lisp guard), 150 ms of
 * low/mid release and the HF release; two seconds of pre-roll is four hold
 * time constants, so an applied region starts on the state a playing preview
 * would have had.
 */
export const DE_ESSER_PREROLL_S = 2.0

/**
 * Activity-scope points: [input peak, output peak (after Duck and EQ, before
 * Air), dB the lisp guard held back, a plosive mark], one per process() call.
 * The mark is always 0 here since the burst treatment moved out; the Plosive
 * Tamer shares the ring and its drawing and sets it on a burst cut.
 * SCOPE_BATCH_MAX bounds the points in one meter message.
 */
export const SCOPE_STRIDE = 4
export const SCOPE_BATCH_MAX = 64

// ── AudioWorklet registration (worklet scope only) ──────────────────────────

if (typeof registerProcessor === 'function') {
  class DeEsserWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.kernel = new DeEsserKernel(sampleRate)
      // Activity-scope points, one per process() call, sent with the meter
      // message. Sized for the meter period at any rate (30 Hz → ≤ 50 quanta of
      // 128 at 192 kHz); a host with smaller quanta folds the extra points into
      // the last slot by max rather than dropping them, which would stretch the
      // scope's time axis. Reused: postMessage clones synchronously.
      this.scope = new Float32Array(SCOPE_BATCH_MAX * SCOPE_STRIDE)
      this.scopeCount = 0
      if (options?.processorOptions?.params) {
        this.kernel.setParams(options.processorOptions.params, true)
      }
      this.port.onmessage = (e) => {
        if (e.data?.type === 'params') this.kernel.setParams(e.data.params)
        else if (e.data?.type === 'listen') this.kernel.setListen(e.data.mode)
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
      const k = this.kernel
      const sc = this.scope
      if (this.scopeCount < SCOPE_BATCH_MAX) {
        const o = this.scopeCount * SCOPE_STRIDE
        sc[o] = k.scopeIn
        sc[o + 1] = k.scopeOut
        sc[o + 2] = k.scopeHeld
        sc[o + 3] = 0
        this.scopeCount++
      } else {
        const o = (SCOPE_BATCH_MAX - 1) * SCOPE_STRIDE
        sc[o] = Math.max(sc[o], k.scopeIn)
        sc[o + 1] = Math.max(sc[o + 1], k.scopeOut)
        sc[o + 2] = Math.max(sc[o + 2], k.scopeHeld)
      }
      const m = k.takeMeter()
      if (m) {
        // Only the filled prefix, so a short batch cannot inject stale points.
        this.port.postMessage({ type: 'gr', ...m, scope: sc.subarray(0, this.scopeCount * SCOPE_STRIDE) })
        this.scopeCount = 0
      }
      return true
    }
  }

  // Guarded: VoxPressor's worklet holds this kernel, so the module can load
  // twice into one AudioContext; only the duplicate registration is swallowed.
  try {
    registerProcessor('de-esser-processor', DeEsserWorkletProcessor)
  } catch (err) {
    if (err?.name !== 'NotSupportedError') throw err
  }
}
