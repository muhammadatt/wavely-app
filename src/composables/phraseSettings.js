/**
 * The silence detector's four fields, for every file, kept per browser.
 *
 * ⚠ ONE STORE, BECAUSE COOL EDIT HAS ONE CONTRACT. The Auto-Cue Settings
 * dialog (manual p. 76) and the Delete Silence dialog (p. 73) show the same
 * four fields, so a narrator who tunes the detector for a recording has tuned
 * it for both features. Keeping them here rather than in either feature's
 * composable is what makes that true — and is why this module exists
 * separately before Delete Silence is built.
 *
 * Per browser, not per file: the fields describe a RECORDING SETUP (a booth, a
 * mic, a room) rather than one file, and a narrator works through chapters
 * recorded the same way. `edgeSettings` is kept for the same reason.
 */
import { reactive, watch } from 'vue'

import { PHRASE_DEFAULTS, normalizePhraseSettings } from '../audio/dsp/phraseDetect.js'

const KEY = 'wavely:phrase-settings'

function load() {
  try {
    return normalizePhraseSettings(JSON.parse(localStorage.getItem(KEY)) ?? {})
  } catch {
    return { ...PHRASE_DEFAULTS }
  }
}

export const phraseSettings = reactive(load())

/** Back to the manual's own starting point. */
export function resetPhraseSettings() {
  Object.assign(phraseSettings, PHRASE_DEFAULTS)
}

watch(phraseSettings, (v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch { /* storage unavailable */ }
})
