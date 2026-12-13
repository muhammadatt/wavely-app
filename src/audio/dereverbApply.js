/**
 * Dereverb's apply: WPE (dsp/wpe.js) over a region, in TIME BLOCKS, with each
 * block's frequency bins spread over worker threads.
 *
 * WHY BLOCKS. WPE's statistics are sums over every frame of a bin, so the
 * natural unit is the whole region — but the STFT of 30 minutes at the STRONG
 * hop is over a gigabyte. A room is the same room for a minute at a time, so
 * the region is cut into `DEREVERB_BLOCK_S` blocks that overlap by
 * `DEREVERB_OVERLAP_S`, each solved on its own statistics, and stitched with a
 * raised-cosine crossfade over the MIDDLE third of each overlap — the first
 * third lets the next block's prediction fill (its first `taps` frames have no
 * past to predict from), the last third the previous block's ends.
 *
 * WHY BINS ACROSS WORKERS. The bins are independent, so a block parallelises
 * over them with no seam at all: each worker takes the block's audio, computes
 * the STFT of its own bin range (the FFTs are a small part of the cost),
 * solves those bins, and returns them; one more job overlap-adds the block
 * back. That keeps a short selection — one block — as parallel as a chapter.
 *
 * The orchestration is pure: `runJob` is injected (the browser passes a worker
 * pool, tests run dsp/wpe.js directly), so the plan and the stitching are
 * tested under node.
 */

import { rfftBinCount } from './dsp/fft.js'
import { frameCount, WPE_STRENGTHS } from './dsp/wpe.js'

export const DEREVERB_BLOCK_S = 60
export const DEREVERB_OVERLAP_S = 3
/**
 * Audio before the selection the solve may read, seconds: the first frames of
 * a region otherwise have no past to predict their tail from.
 */
export const DEREVERB_CONTEXT_S = 1

/**
 * The blocks for a region of `n` samples: [{ from, to }], consecutive ones
 * overlapping by the overlap (fewer samples than a block: one block).
 */
export function planDereverbBlocks(n, sampleRate, { blockS = DEREVERB_BLOCK_S, overlapS = DEREVERB_OVERLAP_S } = {}) {
  const L = Math.round(blockS * sampleRate)
  const O = Math.round(overlapS * sampleRate)
  if (n <= L) return [{ from: 0, to: n }]
  const count = Math.ceil((n - O) / (L - O))
  const step = Math.ceil((n - O) / count)
  const blocks = []
  for (let k = 0; k < count; k++) {
    const from = k * step
    blocks.push({ from, to: k === count - 1 ? n : Math.min(n, from + step + O) })
  }
  return blocks
}

/**
 * The weight of block k+1 at sample `i` of the overlap that starts at `s`
 * (length O): 0 for the first third, a raised cosine across the middle third,
 * 1 after. Block k takes 1 − that, so the two always sum to 1.
 */
export function crossfadeWeight(i, s, O) {
  const a = s + O / 3
  const b = s + (2 * O) / 3
  if (i <= a) return 0
  if (i >= b) return 1
  return 0.5 - 0.5 * Math.cos((Math.PI * (i - a)) / (b - a))
}

/** Split [0, F) into `parts` contiguous bin ranges of near-equal size. */
export function binRanges(F, parts) {
  const p = Math.max(1, Math.min(F, Math.floor(parts)))
  const out = []
  for (let k = 0; k < p; k++) {
    out.push([Math.round((k * F) / p), Math.round(((k + 1) * F) / p)])
  }
  return out
}

/**
 * Dereverberate `channels` (each a Float32Array of the same length).
 *
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {object} o
 * @param {keyof WPE_STRENGTHS} o.strength
 * @param {number} [o.skip]   leading context samples to drop from the result
 * @param {number} [o.parallel]  bin ranges per block (the worker count)
 * @param {(job: object, onBins?: (bins: number, frames: number) => void) => Promise<any>} o.runJob
 *   `{ op: 'bins', x, cfg, f0, f1 }` → `{ re, im, frames }` for those bins;
 *   `{ op: 'synth', re, im, frames, length, cfg }` → Float32Array
 * @param {(fraction: number) => void} [o.onProgress]
 * @param {() => boolean} [o.isCancelled]
 * @returns {Promise<Float32Array[] | null>} null when cancelled
 */
/** Blocks solved at once per channel: bounds memory on a long selection. */
export const BLOCKS_IN_FLIGHT = 2

export async function dereverbChannels(channels, sampleRate, {
  strength = 'medium', skip = 0, parallel = 1, runJob, onProgress, isCancelled = () => false,
  blockS, overlapS,
}) {
  const cfg = WPE_STRENGTHS[strength] ?? WPE_STRENGTHS.medium
  const n = channels[0].length
  const F = rfftBinCount(cfg.size)
  const blocks = planDereverbBlocks(n, sampleRate, { blockS, overlapS })
  const ranges = binRanges(F, parallel)
  // Progress counts bin-frames solved: every block of every channel.
  const total = channels.length * blocks.reduce((s, b) => s + frameCount(b.to - b.from, cfg.size, cfg.shift), 0) * F
  let done = 0
  const report = (frames, bins) => {
    done += frames * bins
    onProgress?.(Math.min(1, done / total))
  }

  const out = channels.map(() => new Float32Array(n - skip))
  for (let ch = 0; ch < channels.length; ch++) {
    const x = channels[ch]
    const y = out[ch]

    // Block k owns its span, crossfaded with k+1 across their overlap; the
    // weights depend only on the plan, so each block is added in as it lands.
    const stitch = (k, part) => {
      const { from, to } = blocks[k]
      const prev = k > 0 ? blocks[k - 1] : null
      const next = k < blocks.length - 1 ? blocks[k + 1] : null
      for (let i = from; i < to; i++) {
        let g = 1
        if (prev && i < prev.to) g = crossfadeWeight(i, from, prev.to - from)
        if (next && i >= next.from) g *= 1 - crossfadeWeight(i, next.from, to - next.from)
        const j = i - skip
        if (j >= 0) y[j] += g * part[i - from]
      }
    }

    const runBlock = async (k) => {
      const blk = blocks[k]
      const seg = x.subarray(blk.from, blk.to)
      const solved = await Promise.all(ranges.map(([f0, f1]) => {
        let reported = 0
        const onBins = (bins, frames) => { report(frames, bins - reported); reported = bins }
        return runJob({ op: 'bins', x: seg.slice(), cfg, f0, f1 }, onBins).then((r) => {
          report(r.frames, f1 - f0 - reported)
          return r
        })
      }))
      if (isCancelled()) return
      const frames = solved[0].frames
      const re = new Float32Array(F * frames)
      const im = new Float32Array(F * frames)
      solved.forEach((r, j) => {
        const off = ranges[j][0] * frames
        re.set(r.re, off)
        im.set(r.im, off)
      })
      solved.length = 0
      const part = await runJob({ op: 'synth', re, im, frames, length: seg.length, cfg })
      if (!isCancelled()) stitch(k, part)
    }

    // At most BLOCKS_IN_FLIGHT blocks at a time: one block's synth overlaps the
    // next block's bins on the workers, and memory stays a couple of blocks
    // whatever the selection's length (all at once, a 30 min selection copied
    // ~2 GB of input before a worker started).
    let nextBlock = 0
    const lane = async () => {
      while (nextBlock < blocks.length && !isCancelled()) await runBlock(nextBlock++)
    }
    await Promise.all(Array.from({ length: Math.min(BLOCKS_IN_FLIGHT, blocks.length) }, lane))
    if (isCancelled()) return null
  }
  return out
}

/** Dry / wet: mix · wet + (1 − mix) · dry, per channel (new arrays). */
export function blendDereverb(dry, wet, mix) {
  if (mix >= 1) return wet
  return wet.map((w, ch) => {
    const d = dry[ch]
    const y = new Float32Array(w.length)
    for (let i = 0; i < w.length; i++) y[i] = mix * w[i] + (1 - mix) * d[i]
    return y
  })
}
