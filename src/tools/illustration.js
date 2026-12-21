/**
 * The task pages' drawn illustrations (owner's "Crisp.fm tool landing page
 * template" canvas, November 2026): the hero's editor mock and the "How to"
 * steps' before / after tracks draw a speech-like waveform from this, not from
 * audio. ⚠ ILLUSTRATIONS, NOT MEASUREMENTS: "Hear the difference" is where the
 * real render plays (`LanesPlayer`); these are aria-hidden decoration.
 *
 * Ported from the design's `wavePath` (a seeded, mirrored waveform as one SVG
 * path over a 1000 × 100 viewBox; before and after share the same random
 * sequence, so only the effect differs) with four more kinds for the pages the
 * design did not cover: `level` (a compressor evens the words), `louder` (the
 * whole thing comes up), `echo` (each word rings on into the gap after it) and
 * `harsh` (sharp top-end spikes, the Hi-Freq Limiter's).
 */

export const DEMO_KINDS = ['clicks', 'noise', 'sibilance', 'hum', 'clarity', 'level', 'louder', 'harsh', 'echo']

/** One filled path: `N` columns, `after` = the processed version. */
export function wavePath(kind, after, N) {
  let seed = 11
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  const P = N / 4
  const clicks = [0.083, 0.213, 0.313, 0.463, 0.563, 0.719, 0.833, 0.958].map(f => Math.round(f * N))
  // The room's ring: about 16 dB down by the end of the gap between words.
  const ringFall = Math.exp(-1.9 / (0.2 * P))
  let ring = 0
  const top = []
  const bot = []
  for (let i = 0; i < N; i++) {
    const r1 = rnd(), r2 = rnd(), r3 = rnd(), r4 = rnd()
    const col = i % P
    const word = col < P * 0.8
    const syl = Math.abs(Math.sin(i * 52.8 / N)) ** 0.6 * (0.55 + 0.45 * Math.sin(i * 11 / N + 1))
    let amp = word ? (0.08 + 0.7 * syl) * (0.6 + 0.4 * r1) : 0.012 * (0.5 + r1)
    if (kind === 'noise' && !after) amp += 0.06 * (0.5 + r2)
    if (kind === 'hum' && !after) amp += 0.08 + 0.015 * Math.sin(i * 0.9)
    if (kind === 'clicks' && !after && clicks.includes(i)) amp = Math.max(amp, 0.72 + 0.18 * r2)
    const sib = word && (col % (P * 0.4)) >= P * 0.117 && (col % (P * 0.4)) < P * 0.167
    if ((kind === 'sibilance' || kind === 'harsh') && sib) amp = after ? amp * 0.95 : Math.min(0.95, amp + 0.2 + 0.3 * r2)
    if (kind === 'clarity' && after && word) amp = Math.min(0.95, amp * 1.15 + 0.02 * r2)
    // A compressor: the quiet words come up toward the loud ones.
    if (kind === 'level' && word) amp = after ? 0.32 + 0.45 * amp ** 0.55 * (0.8 + 0.2 * r2) : amp * (i % (2 * P) < P ? 1 : 0.45)
    if (kind === 'louder') amp = after ? amp : amp * 0.42
    if (kind === 'echo' && !after) {
      ring = Math.max(amp, ring * ringFall)
      amp = Math.max(amp, ring * (0.7 + 0.3 * r2))
    }
    amp = Math.min(0.97, amp)
    top.push(50 - amp * 48 * (0.88 + 0.12 * r3))
    bot.push(50 + amp * 48 * (0.88 + 0.12 * r4))
  }
  const x = i => (i / (N - 1) * 1000).toFixed(1)
  let d = `M0,${top[0].toFixed(1)}`
  for (let i = 1; i < N; i++) d += `L${x(i)},${top[i].toFixed(1)}`
  for (let i = N - 1; i >= 0; i--) d += `L${x(i)},${bot[i].toFixed(1)}`
  return `${d}Z`
}
