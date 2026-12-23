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
  /**
   * A dragged MARKER lands on the nearest zero crossing. Its own switch, and
   * ON where the selection's is off, because the two carry different risk: a
   * selection edge is a view of the audio and can be nudged again, while a
   * range edge becomes the START OF AN EXPORTED FILE, where a discontinuity is
   * a click on the first sample. TwistedWave makes the same call from the
   * other side — its "Auto Extend to Crossing" also moves the insertion cursor
   * to the nearest crossing, so the markers you add at the cursor are on a
   * crossing whether you think about it or not.
   */
  snapMarkersZero: true,
  /** A dragged SELECTION edge is taken by a nearby marker or range edge. */
  snapToMarkers: true,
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
