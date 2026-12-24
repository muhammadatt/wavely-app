/**
 * The De-Esser's DET meter — the data side, free of Vue so it can be tested
 * in node (owner, December 2026: it replaced the THRESHOLD view, a scrolling
 * picture of the detector's level, when the REDUCTION waveform came back as
 * the main display — Pro-DS's layout: the waveform says what it did, a meter
 * beside it says what is crossing the threshold now).
 *
 * Both kernels post the detector against its threshold (`det`: `{ lvl, thr,
 * sib }`, dB re the threshold Amount sets; `thr` is the threshold the kernel
 * really used, Sensitivity INCLUDED, and in CLASSIC raised under loud vowels,
 * in NATURAL riding on the voice around each sound). The meter reads each post
 * as dB re the threshold AUTO would use at that moment:
 *
 *     reading = lvl − thr − sensitivityAtPost
 *
 * so the handle, drawn at −Sensitivity, is a fixed place on the scale, and a
 * reading is over the line exactly when the kernel's `lvl > thr` — the
 * comparison it made. A vowel the CLASSIC floor rose under reads low, which is
 * the point: the meter shows how close each sound came to being cut.
 */

/** The scale, dB re the threshold AUTO uses: foot and top of the meter. */
export const DET_METER_FLOOR_DB = -30
export const DET_METER_TOP_DB = 24

/** The bar falls this fast once posts stop (a stage gone quiet), dB/s. */
export const DET_METER_FALL_DB_S = 40
/** Posts older than this count as stopped, ms. */
export const DET_METER_STALE_MS = 250
/** LAST S: held this long, then it falls at DET_METER_FALL_DB_S. */
export const DET_METER_PEAK_HOLD_S = 1.5
/** An S this far under the line is not worth holding as LAST S. */
export const DET_METER_PEAK_MIN_DB = -12

/** A reading this low is "nothing": silence or a stage that has not posted. */
const SILENT_DB = -200

/** One post as a meter reading (see the module note), or null when nothing was heard. */
export function detReading(det, sensitivity) {
  if (!det || !Number.isFinite(det.lvl) || det.lvl <= SILENT_DB || !Number.isFinite(det.thr)) return null
  return det.lvl - det.thr - sensitivity
}

/**
 * The meter's state: `step(det, sensitivity, dtMs, held)` once a frame, then
 * read `level` (dB on the scale, or −Infinity), `sib` (the reading was an S —
 * NATURAL judges nothing else, CLASSIC posts every reading as one) and `peak`
 * (LAST S on the scale, or null).
 */
export function createDetMeter() {
  const m = { level: -Infinity, sib: false, peak: null }
  let lastDet = null
  let sinceMs = Infinity
  let peakAgeS = 0

  m.step = function step(det, sensitivity, dtMs, held) {
    // A stopped transport freezes the meter on what last played, so the
    // handle can be set against the last S.
    if (held) return m
    const dt = Math.min(100, Math.max(0, dtMs || 0))
    sinceMs += dt
    peakAgeS += dt / 1000
    if (det && det !== lastDet) {
      lastDet = det
      sinceMs = 0
      const r = detReading(det, sensitivity)
      m.level = r == null ? -Infinity : r
      m.sib = Boolean(det.sib) && r != null
      if (m.sib && r + sensitivity > DET_METER_PEAK_MIN_DB && (m.peak == null || r >= m.peak || peakAgeS > DET_METER_PEAK_HOLD_S)) {
        m.peak = r
        peakAgeS = 0
      }
    } else if (sinceMs > DET_METER_STALE_MS && m.level > -Infinity) {
      m.level -= DET_METER_FALL_DB_S * dt / 1000
      if (m.level < DET_METER_FLOOR_DB) { m.level = -Infinity; m.sib = false }
    }
    if (m.peak != null && peakAgeS > DET_METER_PEAK_HOLD_S) {
      m.peak -= DET_METER_FALL_DB_S * dt / 1000
      if (m.peak < DET_METER_FLOOR_DB) m.peak = null
    }
    return m
  }

  m.clear = function clear() {
    m.level = -Infinity
    m.sib = false
    m.peak = null
    lastDet = null
    sinceMs = Infinity
    peakAgeS = 0
  }
  return m
}
