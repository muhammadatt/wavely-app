/**
 * Channel Mixer: each side rebuilt from a share of both.
 *
 *   newLeft  = left · leftFromLeft  + right · leftFromRight
 *   newRight = left · rightFromLeft + right · rightFromRight
 *
 * Shares are gains (1 = 100 %); a negative one adds that side upside down.
 */

/** Panel shares, percent: far enough to turn a quiet side up 6 dB. */
export const MIX_MIN_PCT = -200
export const MIX_MAX_PCT = 200

const mix = (id, label, leftFromLeft, leftFromRight, rightFromLeft, rightFromRight) => ({
  id, label, shares: { leftFromLeft, leftFromRight, rightFromLeft, rightFromRight },
})

export const MIX_PRESETS = [
  mix('swap', 'Swap sides', 0, 100, 100, 0),
  mix('left', 'Left to both', 100, 0, 100, 0),
  mix('right', 'Right to both', 0, 100, 0, 100),
  mix('average', 'Mix to both', 50, 50, 50, 50),
  mix('narrow', 'Narrower', 75, 25, 25, 75),
  mix('wide', 'Wider', 125, -25, -25, 125),
  mix('invert-left', 'Invert left', -100, 0, 0, 100),
  mix('invert-right', 'Invert right', 100, 0, 0, -100),
]

export const MIX_UNCHANGED = Object.freeze({ leftFromLeft: 100, leftFromRight: 0, rightFromLeft: 0, rightFromRight: 100 })

export const sameMix = (a, b) => Object.keys(MIX_UNCHANGED).every(k => a[k] === b[k])

/**
 * Mix a rendered stereo region IN PLACE (hand it a render, never a source
 * buffer's own data). `shares` in percent.
 * @returns {number} the loudest sample of the result; over 1 it will clip in most file formats
 */
export function mixChannels([left, right], shares) {
  const ll = shares.leftFromLeft / 100
  const lr = shares.leftFromRight / 100
  const rl = shares.rightFromLeft / 100
  const rr = shares.rightFromRight / 100
  let peak = 0
  for (let i = 0; i < left.length; i++) {
    const l = left[i]
    const r = right[i]
    left[i] = l * ll + r * lr
    right[i] = l * rl + r * rr
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]))
  }
  return peak
}
