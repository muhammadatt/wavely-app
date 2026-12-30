/**
 * Streamed import (docs/disk-backed-audio-stage-2.md, 4.6): a file decoded a
 * block at a time, converted to the editor's sample rate, and cut into the
 * source store's chunks as it goes, with its peak cache built on the way. No
 * more than a chunk and a block of the file is in memory at once.
 *
 *   const kind = streamKind(file.name, firstBytes)       // 'pcm' | 'flac' | 'mp3' | 'mp4' | null
 *   const decoder = await openStream(reader, kind)       // throws UnsupportedStreamError
 *   const result = await importChunks(decoder, { targetRate, chunkFrames, onChunk })
 *   // result: { length, sampleRate, channels, resampleThreads (workers used, 1 = this thread), peaks: { samplesPerPx, channels } }
 *
 * `onChunk({ index, channels })` is awaited: the caller stores the chunk
 * (and may wait for the disk) before the next one is decoded.
 *
 * Pure but for the WebCodecs decoder of the two compressed kinds, so the rest
 * runs in tests without a browser. The worker around it is importWorker.js.
 */
import { createResampler } from '../dsp/resample.js'
import { openResamplePool, pooledResampler } from './resamplePool.js'
import { fourCC, UnsupportedStreamError } from './byteReader.js'
import { openPcm } from './pcmStream.js'
import { openFlac } from './flacStream.js'
import { openCoded } from './codecStream.js'
import { peakBuilder } from '../peakBuilder.js'

/** The peak cache's resolution: what import has always built (useFileImport.js). */
export const PEAK_SAMPLES_PER_PX = 256

/**
 * Which streaming decoder reads a file, from its first bytes (the name only
 * when they say nothing), or null for a format that is not streamed.
 * @param {string} name
 * @param {Uint8Array} head  at least the first 12 bytes
 */
export function streamKind(name, head) {
  const tag = head.length >= 4 ? fourCC(head, 0) : ''
  const kind = head.length >= 12 ? fourCC(head, 8) : ''
  if ((tag === 'RIFF' || tag === 'RF64') && kind === 'WAVE') return 'pcm'
  if (tag === 'FORM' && (kind === 'AIFF' || kind === 'AIFC')) return 'pcm'
  if (tag === 'fLaC') return 'flac'
  if (head.length >= 8 && fourCC(head, 4) === 'ftyp') return 'mp4'
  const ext = String(name).split('.').pop().toLowerCase()
  if (tag.startsWith('ID3')) return ext === 'flac' ? 'flac' : 'mp3'
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3'
  if (ext === 'mp3') return 'mp3'
  return null
}

/** @returns {Promise<{ sampleRate, channels, frames, blocks(), progress? }>} */
export function openStream(reader, kind, env) {
  if (kind === 'pcm') return openPcm(reader)
  if (kind === 'flac') return openFlac(reader)
  if (kind === 'mp3' || kind === 'mp4') return openCoded(reader, kind, env)
  throw new UnsupportedStreamError(`no streaming decoder for "${kind}"`)
}

/**
 * Input frames resampled at a time: decoders hand over a packet at a time
 * (1,024 frames of AAC), and a block that small costs a round trip to the
 * pool for a few milliseconds of audio.
 */
export const RESAMPLE_BATCH_FRAMES = 1 << 17
/** Batches handed to the pool and not yet stored, at most: decoding goes on while they are worked out. */
const BATCHES_AHEAD = 2

/**
 * Run a decoder to its end.
 *
 * @param {object} decoder  from openStream
 * @param {object} options
 * @param {number} options.targetRate   the editor's sample rate
 * @param {number} options.chunkFrames  the store's chunk length
 * @param {(chunk: { index: number, channels: Float32Array[] }) => any} options.onChunk  awaited
 * @param {(fraction: number) => void} [options.onProgress]
 * @param {number} [options.samplesPerPx]
 * @param {{ aborted: boolean }} [options.signal]
 * @param {() => Worker} [options.createResampleWorker]  more threads for the
 *   resampling (resamplePool.js), `resampleThreads` of them; without one, or
 *   when none can start, it is all done here. The samples are the same.
 * @param {number} [options.resampleThreads]
 */
export async function importChunks(decoder, {
  targetRate, chunkFrames, onChunk, onProgress = null, samplesPerPx = PEAK_SAMPLES_PER_PX, signal = null,
  createResampleWorker = null, resampleThreads = 2, batchFrames = RESAMPLE_BATCH_FRAMES,
}) {
  const { sampleRate: fromRate, channels } = decoder
  if (!(channels >= 1) || !(fromRate > 0)) throw new UnsupportedStreamError('the file names no channels or no sample rate')
  const ratio = targetRate / fromRate
  const expected = Math.round((decoder.frames ?? decoder.estimatedFrames ?? 0) * ratio)
  const converts = fromRate !== targetRate
  const pool = createResampleWorker && converts && resampleThreads > 1
    ? await openResamplePool(createResampleWorker, { fromRate, toRate: targetRate, threads: resampleThreads })
    : null
  const pooled = pool ? pooledResampler(pool, fromRate, targetRate, channels) : null
  const resamplers = pool ? null : Array.from({ length: channels }, () => createResampler(fromRate, targetRate))
  const peaks = peakBuilder(channels, samplesPerPx, expected)

  let chunk = Array.from({ length: channels }, () => new Float32Array(chunkFrames))
  let fill = 0
  let index = 0
  let length = 0
  let decoded = 0
  let lastProgress = -1

  async function emit(final) {
    if (fill === 0) return
    const out = final && fill < chunkFrames ? chunk.map(d => d.slice(0, fill)) : chunk
    await onChunk({ index, channels: out })
    index++
    fill = 0
    // The caller may have kept (or transferred) the arrays.
    if (!final) chunk = Array.from({ length: channels }, () => new Float32Array(chunkFrames))
  }

  async function push(block) {
    const n = block[0].length
    for (let c = 0; c < channels; c++) peaks.add(c, block[c])
    for (let at = 0; at < n;) {
      const take = Math.min(n - at, chunkFrames - fill)
      for (let c = 0; c < channels; c++) chunk[c].set(block[c].subarray(at, at + take), fill)
      fill += take
      at += take
      length += take
      if (fill === chunkFrames) await emit(false)
    }
  }

  // Decoded blocks gathered into a batch before they are resampled.
  let batch = []
  let batched = 0
  function takeBatch() {
    const parts = batch
    batch = []
    batched = 0
    if (parts.length === 1) return parts[0]
    const total = parts.reduce((n, b) => n + b[0].length, 0)
    return Array.from({ length: channels }, (_, c) => {
      const out = new Float32Array(total)
      let at = 0
      for (const b of parts) { out.set(b[c], at); at += b[c].length }
      return out
    })
  }
  // Batches at the pool, oldest first: stored in the order they were decoded.
  const ahead = []
  async function settle(keep) {
    while (ahead.length > keep) await push(await ahead.shift())
  }

  try {
    for await (const block of decoder.blocks()) {
      if (signal?.aborted) throw new DOMException('Import cancelled', 'AbortError')
      if (block.length !== channels) throw new Error('the channel count changes part way through the file')
      decoded += block[0].length
      if (!converts) await push(block)
      else {
        // A decoder may hand out views of a buffer it keeps: a batch of several blocks is a copy.
        batch.push(block)
        batched += block[0].length
        if (batched >= batchFrames) {
          const input = takeBatch()
          if (pooled) {
            ahead.push(pooled.process(input))
            await settle(BATCHES_AHEAD - 1)
          } else await push(input.map((d, c) => resamplers[c].process(d)))
        }
      }
      if (onProgress) {
        const total = decoder.frames ?? decoder.estimatedFrames
        const fraction = total ? Math.min(1, decoded / total) : 0
        if (fraction - lastProgress >= 0.01) { lastProgress = fraction; onProgress(fraction) }
      }
    }
    if (converts) {
      if (batched) {
        const input = takeBatch()
        if (pooled) ahead.push(pooled.process(input))
        else await push(input.map((d, c) => resamplers[c].process(d)))
      }
      if (pooled) ahead.push(pooled.flush())
      await settle(0)
      if (!pooled) await push(resamplers.map(r => r.flush()))
    }
    await emit(true)
  } finally {
    pool?.close()
  }
  if (length === 0) throw new Error('the file holds no audio')
  return { length, sampleRate: targetRate, channels, sourceRate: fromRate, resampleThreads: pool ? pool.threads : 1, peaks: { samplesPerPx, channels: peaks.finish() } }
}
