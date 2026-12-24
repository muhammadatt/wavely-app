/**
 * Per-effect help content — the pages behind the harness's `?` button.
 *
 * ── THE PAGES LIVE ON THEIR OWN URL ─────────────────────────────────────────
 * Each entry is rendered as a standalone page at `/help/<window-id>/` (the
 * `help/index.html` entry, `src/help/`), which the `?` opens in a new browser
 * tab. It used to be an overlay inside the plugin window, and the windows are
 * small and all different sizes, so the same text read differently in every
 * one. The page imports nothing from the editor — only this directory — so it
 * loads fast and cannot pull the audio engine into a help tab.
 *
 * ── THE SHAPE IS FIXED SO THE PANEL CANNOT DRIFT ────────────────────────────
 * Each entry is data, not markup. There is no rich text, no markdown and no
 * HTML, which is deliberate: fifteen authors editing fifteen files will not
 * converge on one layout by agreement, and the one thing this panel has to be
 * is the same panel on every effect. The component owns how a section looks;
 * this directory owns only what it says.
 *
 * ── KEYED BY WINDOW ID, WHICH IS WHY NO PLUGIN HAD TO BE TOUCHED ────────────
 * The keys are the same ids `FloatingWindow` already receives as `windowId`
 * and `src/ui/registry.js` already uses for its operations. The harness looks
 * its own help up by the id it was given, so adding help to a window is a file
 * here and nothing else — no prop to thread, no import in a faceplate, and no
 * chance of a window showing another effect's instructions.
 *
 * ── EDITING ─────────────────────────────────────────────────────────────────
 * One file per effect under this directory. To add an effect: write
 * `<window-id>.js` exporting the shape below, then add the import and the entry
 * here. `test/ui/helpContent.test.js` fails if an effect window has no entry,
 * so the list cannot silently fall behind the app.
 *
 * ── THE SHAPE ───────────────────────────────────────────────────────────────
 *
 *   summary   string    Required. One sentence: what this effect does to the
 *                       audio. Written like the registry's own `desc` — a verb
 *                       phrase about the user's file, not about the DSP.
 *
 *   intro     string[]  Required, 1–3 paragraphs. The page's Intro: what the
 *                       plugin is (and what it is modelled on, where it is),
 *                       what it is for, and when to reach for it rather than
 *                       its neighbours. Prose, not a list
 *
 *   controls  [control]  Required. One entry per control on the faceplate, in
 *                       the order they appear on it (fields below). `label`
 *                       must match what is printed on the panel exactly — a
 *                       help entry naming a knob that is not there is worse
 *                       than no entry. Controls that are not on the panel
 *                       (bench rows, pinned parameters) are not documented.
 *
 *   quickStart string[]  Required, 2–6 entries. The fastest route from opening
 *                       the window to a good result, in order — the manuals'
 *                       "Quick Start" (Waves' CLA-2A and Parallel Particles
 *                       guides are the model). Name the controls as printed
 *
 *   notes     string[]  Optional. The "Worth knowing" tips (see VOICE below)
 *
 * ── A CONTROL ENTRY ─────────────────────────────────────────────────────────
 *
 *   label     string    Required. Exactly as printed on the panel
 *   text      string    Required. One sentence: what it controls
 *   group     string    Optional. The panel section it sits in (DE-ESS, AIR…);
 *                       consecutive controls with the same group share a
 *                       heading on the page
 *   details   string[]  Optional. Further paragraphs: how it behaves, what it
 *                       interacts with, the technical detail behind it
 *   range     string    Optional. Its travel, with units: `0 to 100`,
 *                       `−24 to +24 dB in 0.1 dB steps`, `COMP, LIMIT`
 *   default   string    Optional. What a fresh window opens at
 *   shot      string    Optional. A `data-help` id carried by the control's
 *                       element on the panel. `npm run help:shots` crops it
 *                       into `public/help/shots/<id>/<shot>.png`; the page shows
 *                       the crop beside the entry. The whole window is always
 *                       shot as the Interface image
 *
 * ── VOICE ───────────────────────────────────────────────────────────────────
 * Partly enforced by the test: second person, present tense, sentence case,
 * exact numbers with units, no emoji. Prose (summary, intro, quick start,
 * control text and details, notes) ends every sentence with a full stop —
 * these are pages to read, not UI strings. Labels, groups, ranges and defaults
 * are names and values copied from the panel and stay bare.
 *
 * Notes are TIPS: what to try, what to reach for instead, what order to work
 * in, what is easy to get wrong. Not how the plugin works inside — no latency
 * figures, measurement mechanics or history of what moved where.
 */

import airBand from './air-band.js'
import autoLeveler from './auto-leveler.js'
import sibilanceEditor from './clip-gain-deesser.js'
import fetPunch from './fet-punch.js'
import hfLimiter from './hf-limiter.js'
import deEsser from './de-esser.js'
import humRemover from './hum-remover.js'
import spectralDenoise from './spectral-denoise.js'
import loudness from './loudness.js'
import manualEq from './manual-eq.js'
import noiseReduction from './noise-reduction.js'
import dereverb from './dereverb.js'
import normalize from './normalize.js'
import optoSmooth from './opto-smooth.js'
import phatass from './phatass.js'
import pluginChain from './plugin-chain.js'
import plosive from './plosive.js'
import resonanceSuppressor from './resonance-suppressor.js'
import saturationBench from './saturation-bench.js'
import schepsParallel from './scheps-parallel.js'
import softClipper from './soft-clipper.js'
import spectrumAnalyzer from './spectrum-analyzer.js'
import statistics from './statistics.js'
import inflator from './inflator.js'
import vocalSaturation from './vocal-saturation.js'
import voicerx from './voicerx.js'
import voxPressor from './vox-pressor.js'
import { HELP_META, helpSlug, helpSlugsFor } from './meta.js'

export const HELP = {
  'air-band': airBand,
  'auto-leveler': autoLeveler,
  'clip-gain-deesser': sibilanceEditor,
  'fet-punch': fetPunch,
  'hf-limiter': hfLimiter,
  'de-esser': deEsser,
  'hum-remover': humRemover,
  'spectral-denoise': spectralDenoise,
  loudness,
  'manual-eq': manualEq,
  'noise-reduction': noiseReduction,
  dereverb,
  normalize,
  'opto-smooth': optoSmooth,
  phatass,
  plosive,
  'resonance-suppressor': resonanceSuppressor,
  'saturation-bench': saturationBench,
  'scheps-parallel': schepsParallel,
  'soft-clipper': softClipper,
  'spectrum-analyzer': spectrumAnalyzer,
  statistics,
  'plugin-chain': pluginChain,
  'inflator': inflator,
  'vocal-saturation': vocalSaturation,
  voicerx,
  'vox-pressor': voxPressor,
}

export { HELP_CATEGORIES, HELP_META, publishedHelpIds, listedHelpIds, helpSlug, helpSlugsFor } from './meta.js'

const ID_BY_SLUG = new Map(Object.keys(HELP_META).flatMap(id => helpSlugsFor(id).map(slug => [slug, id])))

/** The window id a URL segment names, or null. */
export function helpIdForSlug(slug) {
  return ID_BY_SLUG.get(slug) ?? null
}

/**
 * The URL of an effect's help page. Trailing slash: the build emits each page
 * as `help/<slug>/index.html`, which every static host serves at this path
 * with no rewrite rule.
 */
export function helpUrl(windowId) {
  return `/help/${helpSlug(windowId)}/`
}

/**
 * Help for one window, or null.
 *
 * Null rather than a stub, because the harness uses it to decide whether to
 * show the `?` at all: a button that opens an empty panel is worse than no
 * button. Nothing else in the app should special-case a missing entry.
 */
export function helpFor(windowId) {
  return HELP[windowId] ?? null
}
