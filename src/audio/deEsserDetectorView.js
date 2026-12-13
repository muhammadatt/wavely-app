/**
 * The De-Esser's DETECTOR view — the data side, free of Vue and the audio
 * graph so it can be tested in node.
 *
 * Both kernels post the detector against its threshold (`det`: `{ lvl, thr,
 * sib }`, dB re the threshold Amount sets, Sensitivity not counted) at their
 * meter rate, delayed to line up with the output. Each NEW post is one column
 * here. With it goes what the scope ring (deEsserScope.js) gained since the
 * last post — the deepest cut and whether the lisp guard held — so the view
 * can shade the cut under the level it was decided on, on one time base.
 *
 * Every column also keeps the Sensitivity in effect when it was recorded. The
 * view draws each column's threshold as `thr + sensRecorded − sensNow`: the
 * line where it would be NOW, against levels already heard. So dragging the
 * line, even while stopped, shows at once which of the last few seconds' S's
 * the new setting would catch (coral), while the cut shading still shows what
 * the old setting did.
 */

/** Columns kept: ~17 s at the kernels' 30 Hz meter, well past the face. */
export const DETECTOR_COLUMNS = 512

/** dB the cut shading may fall per column (shadeColumns' release, at ~30 Hz). */
export const DETECTOR_SHADE_FALL_DB = 4.5

/** A reading this low is "nothing": silence or a stage that has not posted. */
export const DETECTOR_SILENT_DB = -200

export function createDetectorRing(capacity = DETECTOR_COLUMNS) {
  const lvl = new Float32Array(capacity)
  const thr = new Float32Array(capacity)
  const sens = new Float32Array(capacity)
  const sib = new Uint8Array(capacity)
  const cut = new Float32Array(capacity)
  const guard = new Uint8Array(capacity)
  const t = new Float64Array(capacity)
  let head = 0
  let filled = 0
  let lastDet = null
  let shade = 0
  let scopeHead = -1
  let scopeFilled = 0
  const view = { lvl, thr, sens, sib, cut, guard, t, capacity, head: 0, filled: 0 }

  /** The deepest cut and the guard over the scope points added since the last call. */
  function scopeDelta(scope) {
    if (!scope || !(scope.filled > 0)) {
      scopeHead = -1
      scopeFilled = 0
      return { depth: 0, held: false }
    }
    const cap = scope.capacity
    let n
    if (scopeHead < 0 || scope.filled < scopeFilled) n = Math.min(scope.filled, 8)
    else n = (scope.head - scopeHead + cap) % cap
    scopeHead = scope.head
    scopeFilled = scope.filled
    let depth = 0
    let held = false
    for (let i = 1; i <= n; i++) {
      const k = (scope.head - i + cap) % cap
      const a = scope.inPeak[k]
      const b = scope.outPeak[k]
      if (a > 0 && b > 0 && a > b) depth = Math.max(depth, 20 * Math.log10(a / b))
      if (scope.held[k] >= 0.5) held = true
    }
    return { depth, held }
  }

  return {
    /**
     * Take the detector's latest post. Returns true when it was new (a column
     * was added). `clock` is the view's time in seconds, `sensitivity` the
     * Sensitivity in effect, `scope` the scope ring's view or null.
     */
    push(det, clock, sensitivity, scope) {
      if (!det || det === lastDet) return false
      lastDet = det
      const { depth, held } = scopeDelta(scope)
      shade = Math.max(depth, shade - DETECTOR_SHADE_FALL_DB)
      const silent = !Number.isFinite(det.lvl) || det.lvl <= DETECTOR_SILENT_DB
      lvl[head] = silent ? DETECTOR_SILENT_DB : det.lvl
      // A post with nothing heard carries a stale threshold (CLASSIC's from
      // before the last change): NaN, and the view carries the line across it.
      thr[head] = silent || !Number.isFinite(det.thr) ? NaN : det.thr
      sens[head] = sensitivity
      sib[head] = det.sib ? 1 : 0
      cut[head] = shade >= 0.75 ? shade : 0
      guard[head] = held && shade >= 0.75 ? 1 : 0
      t[head] = clock
      head = head + 1 === capacity ? 0 : head + 1
      if (filled < capacity) filled++
      return true
    },
    view() {
      view.head = head
      view.filled = filled
      return view
    },
    clear() {
      head = 0
      filled = 0
      shade = 0
      lastDet = null
      scopeHead = -1
      scopeFilled = 0
    },
  }
}

/** A column's threshold as it would sit now (see the module note). */
export function thresholdNow(thrRecorded, sensRecorded, sensNow) {
  return thrRecorded + sensRecorded - sensNow
}
