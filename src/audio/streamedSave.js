/**
 * A region too long to hold in memory, encoded to a FILE ON DISK a window at
 * a time (docs/disk-backed-audio-stage-2.md, step 7): what Save, Export and a
 * server upload do with such a region in place of rendering it, encoding it
 * and holding the bytes.
 *
 * The region is read in windows (regionStream.js), each sent to the encode
 * worker's streaming encoder (streamEncode.js), and the bytes that come back
 * are written to an output file in this tab's disk directory
 * (spillStore.js `output`). The result is a `File` the browser reads from
 * disk as it is used: written to the user's file, zipped, downloaded or
 * uploaded in slices, none of which loads it.
 *
 * ⚠ THE FILE EXISTS TWICE FOR A MOMENT: here, and where it is delivered. The
 * caller `dispose()`s ours once it has been delivered.
 *
 * Worker construction and the output file are injected so the suite runs it
 * in-process on a fake disk.
 */
import { regionFrameCount } from './regionRender.js'
import { regionWindows } from './regionStream.js'

function waitFor(worker, type) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const msg = e.data
      if (msg?.type === 'error') reject(Object.assign(new Error(msg.message ?? 'encode failed'), { name: msg.name ?? 'Error' }))
      else if (msg?.type === type) resolve(msg)
    }
    worker.onerror = e => reject(new Error(e?.message || 'encode worker failed'))
  })
}

/**
 * @param {object} o
 * @param {{ format, bitDepth, sampleRate, bitrate }} o.settings  Save's settings
 * @param {() => Worker} o.createWorker   an encode worker (workers/encodeWorker.js)
 * @param {() => object} o.openOutput     → `{ write(bytes, at), finish() → File, abort(), remove() }`
 * @param {(stage: string, fraction: number) => void} [o.onProgress]
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{ blob: Blob, mime: string, size: number, dispose: () => Promise<void> }>}
 */
export async function encodeRegionToFile(segments, start, end, sampleRate, channels, {
  settings, createWorker, openOutput, onProgress = null, signal = null, windowFrames, why = 'save',
}) {
  const total = regionFrameCount(start, end, sampleRate)
  const worker = createWorker()
  let output = null
  try {
    const ready = waitFor(worker, 'ready')
    worker.postMessage({ type: 'open', settings, fromRate: sampleRate, channels, totalFrames: total })
    // Opening refuses what cannot be written (a WAV past 4 GB) before a file is made.
    const { mime } = await ready
    output = openOutput()
    let at = 0
    const put = async (bytes) => {
      if (!bytes?.length) return
      const length = bytes.length
      await output.write(bytes, at)
      at += length
    }
    for await (const { from, data } of regionWindows(segments, start, end, sampleRate, channels, { frames: total, windowFrames, why })) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      const reply = waitFor(worker, 'bytes')
      worker.postMessage({ type: 'push', channelData: data }, data.map(d => d.buffer))
      await put((await reply).bytes)
      onProgress?.('encode', Math.min(1, (from + data[0].length) / Math.max(1, total)))
    }
    const done = waitFor(worker, 'done')
    worker.postMessage({ type: 'finish' })
    const { bytes, header } = await done
    await put(bytes)
    if (header?.length) await output.write(header, 0)
    const file = await output.finish()
    const made = output
    onProgress?.('encode', 1)
    return {
      // Typed: an OPFS file has no type of its own, and a download or an upload reads it.
      blob: file.type === mime || !file.slice ? file : file.slice(0, file.size, mime),
      mime,
      size: file.size,
      dispose: () => made.remove(),
    }
  } catch (err) {
    await output?.abort()
    throw err
  } finally {
    worker.terminate()
  }
}
