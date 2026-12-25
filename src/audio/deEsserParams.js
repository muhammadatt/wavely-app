/**
 * De-Esser's UI params: defaults and the mappings to kernel params, for the
 * softener and for its Reso stage. Split out of effects/deEsser.js so
 * node can import it — the wrapper pulls Vite `?worker&url` specifiers.
 */

import { hfResoKernelParams } from './deEsserResoStage.js'
import { softenKernelParams } from './deEsserSoftenStage.js'
import { DE_ESSER_TUNING, SENSITIVITY_MAX_DB } from './deEsserProcessor.js'

export { SENSITIVITY_MAX_DB }
import { EVENT_KERNEL_DEFAULTS } from './dsp/eventDeEsser.js'

/**
 * The two ways the De-Esser cuts. DYNAMIC: the Duck and the EQ, a compressor
 * on the "s" band (the original). EVENT: one gain per "s", decided with
 * lookahead (dsp/eventDeEsser.js) — the "s" comes out a quieter copy of
 * itself, at the cost of EVENT_LOOKAHEAD_MS of latency. Each mode keeps its
 * own Amount / Split; Guard, Detect, Air, Soften and the advanced Sensitivity
 * are shared.
 */
export const DE_ESSER_MODES = ['dynamic', 'event']
/** EVENT's Threshold range, dB of the "s" peak over the voice around it. */
export const EVENT_THRESHOLD_MIN_DB = -6
export const EVENT_THRESHOLD_MAX_DB = 24
/**
 * EVENT's Amount lowers its threshold as well as raising its ratio, as
 * DYNAMIC's Amount does, so the two modes cut about the same at the same
 * Amount: threshold = Threshold knob − DROP · (Amount/100)^SHAPE. Wired to the
 * ratio alone, EVENT cut 40–60 % of DYNAMIC's median "s" cut at every Amount
 * (Amount 60: −2.9 / −5.3 / −3.6 dB against −6.5 / −7.5 / −5.6). Fitted on
 * three narration clips, `node scripts/sibilance-shape.mjs --fit-event`: rms
 * 1.0 dB of median cut against DYNAMIC (split 33) from Amount 20 to 100; the
 * steep start is because DYNAMIC's lowest settings already cut most "s" a little.
 */
export const EVENT_AMOUNT_THRESHOLD_DROP_DB = 6
export const EVENT_AMOUNT_DROP_SHAPE = 0.35

/**
 * Guard (0–100 %) → the lisp guard's floor, dB relative to the held voice.
 * 0 is off; 1–100 run −22 → −10 in a straight line, so 50 % is the −16 that
 * shipped as the switch's ON. Measured on two real narration clips and the
 * "Fix slide" clip: −20 and below cut the same as the guard off at the default
 * Duck 40 / EQ 20 (and within 0.4 dB at Duck 80 / EQ 60), so the knob's bottom
 * joins OFF without a step; at −10 a strident "s" keeps only −2 to −5.5 dB of
 * cut and its tilt turns positive (+1 to +3 dB) — the strict end.
 */
export const GUARD_FLOOR_LOOSE_DB = -22
export const GUARD_FLOOR_STRICT_DB = -10
export function guardToFloorDb(guard) {
  const g = Math.min(100, Math.max(0, Number(guard) || 0))
  return GUARD_FLOOR_LOOSE_DB + (g / 100) * (GUARD_FLOOR_STRICT_DB - GUARD_FLOOR_LOOSE_DB)
}
/** The Guard amount, honouring the retired boolean (`lispGuard: false` = 0). */
export function guardOf(params) {
  if (params.lispGuard === false) return 0
  return params.guard ?? DE_ESSER_DEFAULTS.guard
}

export const DE_ESSER_DEFAULTS = {
  // The two cutting stages, in chain order. Duck turns the whole "s" down with
  // its shape intact; EQ then cuts the top of what the duck left — its
  // detector hears the ducked signal. Each is a macro over threshold, ratio and
  // depth (duckTo* / amountTo* in deEsserProcessor.js).
  duck: 40, // %
  amount: 20, // %, the EQ stage
  context: 50, // %, Module C depth; 0 = fixed threshold
  rotator: 'sidechain', // 'off' | 'sidechain' | 'inpath'
  release: 40, // ms, HF release outside vowels — fixed, not on the panel
  vowelRelease: true, // let go fast when a vowel starts
  // ⚠ PINNED TO SHELF and off the panel (owner's call): the EQ cuts everything
  // above the Band corner. The kernel still takes 'band' (cut the sibilance band
  // and return to flat above it), for the bench and the tests.
  shape: 'shelf', // 'shelf' | 'band'
  // Lisp guard strength, 0–100 %: no cut may take an "s" further below the
  // voice than a floor this sets (guardToFloorDb). 0 = off; 50 = −16 dB.
  guard: 100,
  band: 4500, // Hz, the EQ band's lower corner, 3000–6000 — see bandTuningFor
  // 0–100 %: the band-limited ResoTame after the softener, a macro over its
  // threshold, depth and max cut (HF_RESO_KNOTS). 0 takes the stage out of the
  // chain entirely — no latency, bit-identical to the softener alone.
  // ⚠ OFF THE PANEL since October 2026: its knob's slot went to Soften. Kept
  // (and tested) so it can come back; nothing sets it.
  resoAmount: 0,
  // 0–10: SOFTEN, the onset softener at the end of the chain
  // (deEsserSoftenStage.js — moved here from PHATaSS). 0 takes it out of the
  // chain entirely: no latency, bit-identical to the softener alone.
  soften: 0,
  detect: 4000, // Hz, the detector's high-pass corner, 3000–8000 — see detectCompDb
  // Hz, the detector's low-pass corner, 4000–20000; 20000 is OFF (detector is high-pass only).
  // Ships at 12 kHz (owner, December 2026; was OFF). The kernel's own default stays OFF.
  detectHigh: 12000,
  air: 0, // dB of Air Band lift after the cut — Air Boost's curve, 0–6: the one value in effect
  // AUTO (HF RESTORE): while on, the measurement owns `air` — it writes the
  // knob (deEsserAutoAir.js) — and touching the knob takes over and turns it
  // off, keeping the value, as the compressors' auto makeup does. The key keeps
  // its old name (`comp`) so saved presets still read.
  comp: true,
  // 'voiced' (vowels only — never lifts the "s" or the gaps) | 'static'.
  // ⚠ PINNED TO VOICED and off the panel since the Modula redesign (owner's
  // call): STATIC hands the cut back on every "s" and lifts the room in the
  // gaps. The kernel still takes both, for the bench and the tests.
  airMode: 'voiced',
  // Measured from the whole file, not a user setting — see useDeEsser.
  levelOffset: 0, // dB, file gated RMS minus nominal
  // 'event' (shown as NATURAL) ships; 'dynamic' is shown as CLASSIC (owner,
  // December 2026: the panel names say what you hear, the ids stay for
  // presets, chains and links). See DE_ESSER_MODES.
  mode: 'event',
  // EVENT mode: Amount = % of the "s" peak's excess over Threshold taken off
  // (the decision's ratio), Threshold = dB of that peak over the voice around
  // it, Split = how much of the cut stays above EVENT_SPLIT_HZ (0 all wide,
  // 100 the top alone).
  eventAmount: 60,
  // OFF THE PANEL and out of presets (owner, December 2026: the two modes
  // should both be Amount-only, and Amount already lowers it — see
  // EVENT_AMOUNT_THRESHOLD_DROP_DB). Kept as a param for the bench and tests.
  eventThreshold: 6,
  eventSplit: 0,
  // ADVANCED (owner, December 2026): a Sensitivity knob shown behind an
  // Advanced toggle, dB added to the threshold Amount sets in EITHER mode —
  // positive catches quieter "s", negative leaves borderline ones alone. It
  // acts ONLY while `advanced` is on, so the toggle off renders exactly what
  // ships whatever the knob says. A patch value: presets carry both.
  advanced: false,
  sensitivity: 0,
}

/** The Sensitivity in effect, dB (0 unless Advanced is on), clamped. */
export function sensitivityDbOf(params) {
  if (!params.advanced) return 0
  const s = Number(params.sensitivity) || 0
  return Math.min(SENSITIVITY_MAX_DB, Math.max(-SENSITIVITY_MAX_DB, s))
}

/**
 * The panel's AMOUNT and SPLIT are a view over the two cutting stages, Duck
 * (wide band) and EQ (split band): the Amount is shared between them, `split`
 * being the % that goes to the EQ. Duck and EQ stay the state and what presets
 * store, so nothing here changes the kernel or a saved patch.
 *
 * ⚠ THIS IS NOT THE OLD AMOUNT + SPLIT (retired in the kernel, see the dev log):
 * that divided ONE target between two serial gains, which changes nothing since
 * a gain and a filter commute. This divides two MACROS, each driving its own
 * stage, so the Split moves real threshold, ratio and depth.
 */
export function splitAmount(total, split) {
  const t = Math.min(100, Math.max(0, Number(total) || 0))
  const s = Math.min(100, Math.max(0, Number(split) || 0)) / 100
  const r = v => Math.round(v * 100) / 100
  return { duck: r(t * (1 - s)), amount: r(t * s) }
}

/** The inverse: the Amount (capped at 100) and the Split (null when both stages are 0). */
export function amountSplitOf(duck, amount) {
  const sum = (Number(duck) || 0) + (Number(amount) || 0)
  return { total: Math.min(100, sum), split: sum > 0 ? Math.round((100 * (Number(amount) || 0)) / sum) : null }
}

/** The panel's Amount and Split at the shipping Duck / EQ — what a double-click resets them to. */
export const DE_ESSER_AMOUNT_DEFAULT = amountSplitOf(DE_ESSER_DEFAULTS.duck, DE_ESSER_DEFAULTS.amount).total
export const DE_ESSER_SPLIT_DEFAULT = amountSplitOf(DE_ESSER_DEFAULTS.duck, DE_ESSER_DEFAULTS.amount).split

/** The EVENT stage is in (and the softener's own cut out) in EVENT mode. */
export function eventOn(params) {
  return params.mode === 'event'
}

/** The EVENT stage's kernel params. */
export function eventKernelParams(params) {
  const d = DE_ESSER_DEFAULTS
  const g = guardOf(params)
  const ratio = Math.min(100, Math.max(0, params.eventAmount ?? d.eventAmount)) / 100
  return {
    ...EVENT_KERNEL_DEFAULTS,
    ratio,
    thresholdDb: (params.eventThreshold ?? d.eventThreshold) - EVENT_AMOUNT_THRESHOLD_DROP_DB * ratio ** EVENT_AMOUNT_DROP_SHAPE - sensitivityDbOf(params),
    split: Math.min(100, Math.max(0, params.eventSplit ?? d.eventSplit)) / 100,
    detectHz: params.detect ?? d.detect,
    detectHiHz: params.detectHigh ?? d.detectHigh,
    guardFloorDb: g > 0 ? guardToFloorDb(g) : null,
    voiceLevelDb: DE_ESSER_TUNING.nominalLevelDbfs + (params.levelOffset ?? 0),
    sensitivityDb: sensitivityDbOf(params),
  }
}

/**
 * Map UI param names to kernel param names. In EVENT mode the softener's own
 * cutting stages (Duck, EQ) are 0, so it runs only Air; the EVENT stage after
 * it does the cutting.
 */
export function toKernelParams(params) {
  const ev = eventOn(params)
  return {
    amount: ev ? 0 : params.amount / 100,
    context: params.context / 100,
    rotator: params.rotator,
    releaseMs: params.release,
    vowelRelease: params.vowelRelease,
    shape: params.shape,
    lispGuard: guardOf(params) > 0,
    lispGuardFloorDb: guardToFloorDb(guardOf(params)),
    bandHz: params.band ?? DE_ESSER_DEFAULTS.band,
    levelOffsetDb: params.levelOffset,
    sensitivityDb: sensitivityDbOf(params),
    detectHz: params.detect,
    detectHiHz: params.detectHigh ?? DE_ESSER_DEFAULTS.detectHigh,
    airDb: params.air ?? 0,
    airMode: params.airMode,
    duck: ev ? 0 : (params.duck ?? 0) / 100,
  }
}

/** The Reso pre-stage is in whenever its knob is above 0. */
export function resoOn(params) {
  return (params.resoAmount ?? 0) > 0
}

/** The pre-stage's kernel params: the macro, and the lisp guard when it is on. */
export function resoKernelParams(params) {
  const g = guardOf(params)
  return hfResoKernelParams(params.resoAmount / 100, {
    lispGuard: g > 0,
    guardShiftDb: guardToFloorDb(g) - DE_ESSER_TUNING.lispGuardFloorDb,
  })
}

/** The Soften post-stage is in whenever its knob is above 0. */
export function softenOn(params) {
  return (Number(params.soften) || 0) > 0
}

/** The Soften post-stage's kernel params (the HF Limiter's kernel, shelf out). */
export function softenStageKernelParams(params) {
  return softenKernelParams(params.soften, params.levelOffset)
}
