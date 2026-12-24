/**
 * Saved waveform outlines: each marketing clip's shape, written into its
 * audio manifest (`src/content/marketing/audio/<id>.json`, `samples.<id>.peaks`)
 * so a player can draw it before a byte of audio is fetched. The invite plan
 * shows several players at once and fetches a pair only on Play (two MP3s of
 * ~700 kB each); without this its waveforms stayed empty until then.
 *
 * ── FORMAT ──────────────────────────────────────────────────────────────────
 *   { cols, scale, off, on }
 * `off` / `on` are base64 of one byte per column: the column's PEAK MAGNITUDE
 * (the channel mean, as the players draw it) as a share of `scale`, the
 * louder take's peak, 0–255. Magnitude only — the players draw speech nearly
 * symmetric and ease the edges, so lo = −hi costs nothing visible and halves
 * the size: ~540 characters per clip at 200 columns. Both takes share one
 * scale, so a quieter take still draws smaller.
 *
 * Written by `npm run marketing:render` as it renders, and for clips already
 * on disk by `npm run marketing:peaks` (decodes the committed MP3s).
 */

export const SAVED_PEAK_COLS = 200

/** Peak magnitude of the channel mean per column. `channels`: Float32Array[]. */
export function columnMagnitudes(channels, cols = SAVED_PEAK_COLS) {
  const n = channels[0]?.length ?? 0
  const ch = channels.length
  const out = new Float32Array(cols)
  if (!n) return out
  for (let x = 0; x < cols; x++) {
    const a = Math.floor((x / cols) * n)
    const b = Math.max(a + 1, Math.floor(((x + 1) / cols) * n))
    let m = 0
    for (let i = a; i < b && i < n; i++) {
      let v = 0
      for (let c = 0; c < ch; c++) v += channels[c][i]
      v = Math.abs(v / ch)
      if (v > m) m = v
    }
    out[x] = m
  }
  return out
}

const toBase64 = bytes => btoa(String.fromCharCode(...bytes))
const fromBase64 = (s) => {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** The manifest entry for a dry and a processed take (channel arrays). */
export function encodeSavedPeaks(offChannels, onChannels, cols = SAVED_PEAK_COLS) {
  const off = columnMagnitudes(offChannels, cols)
  const on = columnMagnitudes(onChannels, cols)
  let scale = 0
  for (const arr of [off, on]) for (const v of arr) if (v > scale) scale = v
  const q = arr => Uint8Array.from(arr, v => (scale > 0 ? Math.round((v / scale) * 255) : 0))
  return { cols, scale: Number(scale.toPrecision(5)), off: toBase64(q(off)), on: toBase64(q(on)) }
}

/**
 * A saved entry as the players' peaks at `cols` columns: { off, on }, each a
 * Float32Array of lo / hi pairs in sample units (what `columnPeaks` returns).
 * A target column takes the largest saved column it overlaps; null when the
 * entry is missing or malformed.
 */
export function decodeSavedPeaks(saved, cols) {
  if (!saved || !Number.isFinite(saved.scale) || !saved.off || !saved.on || cols < 1) return null
  let off, on
  try { off = fromBase64(saved.off); on = fromBase64(saved.on) } catch { return null }
  const src = Math.min(off.length, on.length)
  if (!src) return null
  const pairs = (bytes) => {
    const out = new Float32Array(cols * 2)
    for (let x = 0; x < cols; x++) {
      const a = Math.floor((x / cols) * src)
      const b = Math.max(a + 1, Math.floor(((x + 1) / cols) * src))
      let m = 0
      for (let i = a; i < b && i < src; i++) if (bytes[i] > m) m = bytes[i]
      const v = (m / 255) * saved.scale
      out[2 * x] = -v
      out[2 * x + 1] = v
    }
    return out
  }
  return { off: pairs(off), on: pairs(on) }
}
