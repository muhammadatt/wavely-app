import { onScopeDispose, ref, watch } from 'vue'
import { useEditorState } from './useEditorState.js'

/**
 * A measurement of the whole region — the selection, or the file when nothing
 * is selected — that follows the selection, the edits and the active file.
 * Shared by Loudness Normalize and Statistics.
 *
 * ⚠ CALL IT FROM A WINDOW'S SETUP: the measurement and its watchers live as
 * long as the window. It is uncapped by design (see `remeasure`), so re-running
 * it with the window shut would be pure cost.
 *
 * @param {(segments, start, end, sampleRate, channels) => Promise<object>} measure
 * @param {string} what names the measurement in the console on failure
 */
export function useRegionMeasurement(measure, what) {
  const { state, appState, totalDuration } = useEditorState()

  /** The last measurement of the current region, or null while unknown. */
  const measurement = ref(null)
  /** True from the moment the figures go stale, the debounce included. */
  const measuring = ref(false)
  /**
   * What `measurement` was taken of. NOT the same as `region()`: for the
   * debounce after a selection change the old figures are still up.
   */
  const measuredRegion = ref(null)

  /** The region the window works on: the selection, or the whole file. */
  function region() {
    const start = state.selection ? state.selection.start : 0
    const end = state.selection ? state.selection.end : totalDuration.value
    return { start, end }
  }

  let measureSeq = 0
  let measureTimer = null
  /** Set while a pass is in the worker, so a second one cannot be started. */
  let measureInFlight = false
  /** Set when a request arrives mid-pass; the pass re-runs once, on completion. */
  let measureAgain = false
  let disposed = false

  /**
   * Measure the region.
   *
   * ⚠ REPLIES ARE MATCHED TO THE REQUEST THAT ASKED FOR THEM. Dragging a
   * selection edge starts a measurement per settle, the long region can take
   * longer than the short one, and without the sequence check an older reply
   * would land last and leave the readout describing a region nobody has
   * selected.
   *
   * ⚠ AND ONLY ONE PASS IS EVER IN FLIGHT, which the sequence check alone does
   * NOT give you: a superseded request still renders its whole region to a flat
   * buffer, transfers it, and runs the full measurement before its reply is
   * thrown away. Unlike the compressors' measurements this one is uncapped by
   * design, so on an hour of stereo that is hundreds of megabytes of allocation
   * and a serialised worker queue per discarded pass — and the worker is shared,
   * so the queue is in front of every other plugin's measurements too. Anything
   * asked for mid-pass collapses into a single re-run at the end instead, which
   * bounds the work at twice the useful amount however hard the selection is
   * dragged. The re-run reads the CURRENT region, so the last answer is still
   * the right one.
   */
  async function remeasure() {
    measureTimer = null
    if (disposed) return
    if (measureInFlight) {
      measureAgain = true
      return
    }
    const { start, end } = region()
    if (!(end > start) || !state.currentFile) {
      measurement.value = null
      measuring.value = false
      return
    }
    const whole = !state.selection
    const seq = ++measureSeq
    measureInFlight = true
    measuring.value = true
    try {
      const m = await measure(
        state.segments, start, end,
        state.currentFile.sampleRate, state.currentFile.channels,
      )
      if (seq !== measureSeq) return
      measurement.value = m
      measuredRegion.value = { start, end, whole }
    } catch (err) {
      if (seq !== measureSeq || err?.cancelled) return
      console.error(`${what} failed:`, err)
      measurement.value = null
    } finally {
      measureInFlight = false
      if (measureAgain) {
        measureAgain = false
        // Straight back round: the region moved while this pass was running, so
        // what it just measured is not what is selected now.
        remeasure()
      } else if (seq === measureSeq && measureTimer === null) {
        // Not while another pass is waiting out its debounce: that change has
        // already made this reading stale.
        measuring.value = false
      }
    }
  }

  /** Debounced, because dragging a selection edge is a stream of these. */
  function scheduleMeasure() {
    measuring.value = true
    clearTimeout(measureTimer)
    measureTimer = setTimeout(remeasure, 220)
  }

  remeasure()
  watch(() => state.selection, scheduleMeasure, { deep: true })
  // A render replaces buffers in the region, so the reading it produced is stale
  // the moment anything else edits the file.
  watch(() => state.revision, scheduleMeasure)
  // Another file: its own reading, at once. Neither watch above fires when both
  // files have no selection and the same revision count.
  //
  // ⚠ THE SEQUENCE IS BUMPED FIRST, so a pass still measuring the file just
  // left is thrown away when it lands. Without it that pass carried the
  // current sequence number (remeasure only queues a re-run while one is in
  // flight) and its reading became the new file's until the re-run replaced it.
  watch(() => appState.activeDocumentId, () => {
    measureSeq++
    measurement.value = null
    clearTimeout(measureTimer)
    remeasure()
  })
  onScopeDispose(() => {
    disposed = true
    clearTimeout(measureTimer)
  })

  return { measurement, measuring, measuredRegion, region, scheduleMeasure }
}
