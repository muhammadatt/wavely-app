/**
 * How edits and selection edges behave, for every file, kept per browser:
 * smoothing at joins, and what a dragged edge snaps to. A module of its own
 * because the editor state reads it.
 */
import { reactive, watch } from 'vue'

const KEY = 'wavely:edge-settings'

export const EDGE_DEFAULTS = Object.freeze({
  // Crossfade where a cut, paste or silence joins two pieces (audio/joins.js).
  smoothJoins: true,
  snapZero: false,
  snapRuler: false,
  snapPlayhead: false,
})

function load() {
  const out = { ...EDGE_DEFAULTS }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) ?? {}
    for (const k of Object.keys(out)) if (typeof saved[k] === 'boolean') out[k] = saved[k]
  } catch { /* no storage, or nothing usable in it */ }
  return out
}

export const edgeSettings = reactive(load())

watch(edgeSettings, (v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch { /* storage unavailable */ }
})
