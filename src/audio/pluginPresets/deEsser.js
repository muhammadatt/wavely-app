/**
 * De-Esser presets.
 *
 * The panel's controls and nothing else: the mode (DYNAMIC / EVENT, shown as CLASSIC / NATURAL) and
 * EVENT's Amount, Threshold and Split, Duck and EQ (the panel's Amount and
 * Split are a view over this pair; Shape is pinned to shelf), Guard,
 * Band (no longer on the panel), Detect (low and high), Air, AUTO (stored as
 * `comp`) and Soften. Air Mode is pinned to VOICED and is
 * not a preset param; what is MEASURED (AUTO's figure, the file's level) is
 * a property of the file, never the patch; the pinned tuning (Context,
 * Rotator, Release, Reso) stays out so a menu click can never move it.
 * A stored `plosives` (the burst treatment, since moved to the Plosive Tamer)
 * is dropped on load.
 *
 * One factory preset ships, the plugin's own opening state; voicings beyond it
 * are the owner's to cut.
 */

import { definePluginPresets } from './store.js'
import { DE_ESSER_DEFAULTS, DE_ESSER_MODES, SENSITIVITY_MAX_DB } from '../deEsserParams.js'
import {
  AIR_MAKEUP_MAX_DB, BAND_HZ_MIN, BAND_HZ_MAX, DETECT_HZ_MIN, DETECT_HZ_MAX, DETECT_HI_MIN, DETECT_HI_MAX,
} from '../deEsserProcessor.js'
import { SOFTEN_MAX } from '../deEsserSoftenStage.js'

export const DE_ESSER_PRESET_PLUGIN = 'hf-softener'

export const DE_ESSER_PARAM_KEYS = [
  'duck', 'amount', 'guard', 'band', 'detect', 'detectHigh', 'air', 'comp', 'soften',
  'mode', 'eventAmount', 'eventSplit', 'advanced', 'sensitivity',
]

function clamp(v, lo, hi, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return n < lo ? lo : n > hi ? hi : n
}

/** A stored preset's params, checked and filled in (exported for the tests). */
export function normalizeDeEsserPreset(p) {
  return normalize(p)
}

function normalize(p) {
  const d = DE_ESSER_DEFAULTS
  return {
    duck: clamp(p.duck, 0, 100, d.duck),
    amount: clamp(p.amount, 0, 100, d.amount),
    guard: clamp(p.guard, 0, 100, d.guard),
    band: clamp(p.band, BAND_HZ_MIN, BAND_HZ_MAX, d.band),
    detect: clamp(p.detect, DETECT_HZ_MIN, DETECT_HZ_MAX, d.detect),
    detectHigh: clamp(p.detectHigh, DETECT_HI_MIN, DETECT_HI_MAX, d.detectHigh),
    air: clamp(p.air, 0, AIR_MAKEUP_MAX_DB, d.air),
    comp: p.comp === undefined ? d.comp : !!p.comp,
    soften: clamp(p.soften, 0, SOFTEN_MAX, d.soften),
    // A preset saved before EVENT mode existed is a DYNAMIC (CLASSIC) patch —
    // NOT the default, which is now EVENT (NATURAL).
    mode: DE_ESSER_MODES.includes(p.mode) ? p.mode : 'dynamic',
    eventAmount: clamp(p.eventAmount, 0, 100, d.eventAmount),
    eventSplit: clamp(p.eventSplit, 0, 100, d.eventSplit),
    // A preset saved before Advanced existed has it off, Sensitivity 0.
    advanced: p.advanced === undefined ? d.advanced : !!p.advanced,
    sensitivity: clamp(p.sensitivity, -SENSITIVITY_MAX_DB, SENSITIVITY_MAX_DB, d.sensitivity),
  }
}

export const DE_ESSER_PRESETS = [
  {
    id: 'factory:default',
    name: 'Default',
    description: 'The panel as it opens: Duck 40 / EQ 20 on the shelf shape, Guard 50, listening from 4 kHz and cutting from 4.5.',
    params: Object.fromEntries(DE_ESSER_PARAM_KEYS.map(k => [k, DE_ESSER_DEFAULTS[k]])),
  },
]

export function registerDeEsserPresets() {
  return definePluginPresets({
    pluginId: DE_ESSER_PRESET_PLUGIN,
    paramKeys: DE_ESSER_PARAM_KEYS,
    factory: DE_ESSER_PRESETS,
    normalize,
  })
}

registerDeEsserPresets()
