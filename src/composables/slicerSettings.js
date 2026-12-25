/**
 * The transient detector's settings, kept per browser.
 *
 * Its own module because TWO things read it — the Beat Slicer panel and
 * transient navigation (`]` / `[`) — and they must agree: the hits you step
 * through have to be the slices you would get, or the calibration means
 * nothing. A composable importing another composable to reach a module-level
 * reactive would also drag the whole editor in behind it.
 */
import { reactive, watch } from 'vue'

import { TRANSIENT_DEFAULTS, normalizeTransientSettings } from '../audio/dsp/transientDetect.js'

const KEY = 'wavely:slicer-settings'

function load() {
  try {
    return normalizeTransientSettings(JSON.parse(localStorage.getItem(KEY)) ?? {})
  } catch {
    return { ...TRANSIENT_DEFAULTS }
  }
}

export const slicerSettings = reactive(load())

watch(slicerSettings, (v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch { /* no storage */ }
})

export function resetSlicerSettings() {
  Object.assign(slicerSettings, TRANSIENT_DEFAULTS)
}
