import { reactive, watch } from 'vue'

import { SILENCE_TRIM_DEFAULTS, normalizeSilenceTrim } from '../audio/silenceTrim.js'

/** Remove Silences' two settings, kept per browser. */
const KEY = 'wavely:silence-trim'

function load() {
  try {
    return normalizeSilenceTrim(JSON.parse(localStorage.getItem(KEY)) ?? {})
  } catch {
    return { ...SILENCE_TRIM_DEFAULTS }
  }
}

export const silenceTrimSettings = reactive(load())

export function resetSilenceTrimSettings() {
  Object.assign(silenceTrimSettings, SILENCE_TRIM_DEFAULTS)
}

watch(silenceTrimSettings, (v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch { /* storage unavailable */ }
})
