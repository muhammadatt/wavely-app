/**
 * Mix Paste: a clip ADDED to the audio already there, where Paste pushes that
 * audio later. Music or room tone under a voice.
 */

/** Panel range for the clip's level, dB. Low enough to tuck a music bed far under a voice. */
export const MIX_LEVEL_MIN_DB = -40
export const MIX_LEVEL_MAX_DB = 12

/**
 * Add `clip` to a rendered region IN PLACE (hand it a render, never a source
 * buffer's own data). A clip with fewer channels than the region goes on every
 * one of them, its last channel standing in as it does in playback; a clip
 * with MORE must be mixed down by the caller first, or its other side is lost.
 *
 * @param {Float32Array[]} base  the region, already as long as the mix
 * @param {Float32Array[]} clip
 * @param {number} levelDb  gain on the clip alone; the region keeps its level
 * @returns {number} the loudest sample of the result; over 1 it will clip in most file formats
 */
export function mixClipInto(base, clip, levelDb) {
  const gain = 10 ** (levelDb / 20)
  let peak = 0
  base.forEach((out, ch) => {
    const add = clip[Math.min(ch, clip.length - 1)]
    const n = Math.min(out.length, add.length)
    for (let i = 0; i < n; i++) out[i] += add[i] * gain
    for (let i = 0; i < out.length; i++) {
      const a = out[i] < 0 ? -out[i] : out[i]
      if (a > peak) peak = a
    }
  })
  return peak
}
