/** What the one channel is made of. `all` averages, so it can never clip. */
export const MONO_SOURCES = ['all', 'left', 'right']

/**
 * One channel out of several. ⚠ `all` MIXES INTO THE FIRST ARRAY IT IS GIVEN
 * (an hour of stereo is over a gigabyte; a third copy is not affordable), so
 * hand it a render, never a source buffer's own data.
 *
 * @param {Float32Array[]} channelData
 * @param {'all' | 'left' | 'right'} source
 * @returns {Float32Array}
 */
export function toMono(channelData, source) {
  const [first, second = first] = channelData
  if (source === 'left') return first
  if (source === 'right') return second
  const n = channelData.length
  if (n === 1) return first
  for (let i = 0; i < first.length; i++) {
    let sum = 0
    for (let c = 0; c < n; c++) sum += channelData[c][i]
    first[i] = sum / n
  }
  return first
}
