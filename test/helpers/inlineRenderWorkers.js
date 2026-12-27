/**
 * The two workers a streamed apply uses, run in-process for tests, delivered
 * a turn of the event loop later as a real worker's messages are.
 *
 * ⚠ Import this BEFORE anything that imports a plugin's processor module:
 * the worklet host installs its globals as it loads, and a processor module
 * evaluated before that registers nothing (src/audio/workletHost.js).
 */
import { serveWorkletHost } from '../../src/audio/workletHostServer.js'
import { renderChunk } from '../../src/audio/chunkRender.js'
import { serveStreamOps } from '../../src/audio/streamOps.js'

function pair(serve) {
  let alive = true
  const later = fn => setTimeout(() => { if (alive) fn() }, 0)
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage: msg => later(() => inside.onmessage?.({ data: msg })),
    terminate: () => { alive = false },
  }
  const inside = {
    onmessage: null,
    postMessage: msg => later(() => worker.onmessage?.({ data: msg })),
  }
  serve(inside)
  return worker
}

/** workers/renderWorker.js: a chain of worklet processors, fed in order. */
export const inlineRenderWorker = () => pair(inside => serveWorkletHost(inside, globalThis))

/** workers/processWorker.js, as far as `renderChunk` goes. `count` receives how many are alive at once. */
export function inlineChunkWorker(stats = { live: 0, most: 0, made: 0 }) {
  return () => {
    stats.made++
    return pair((inside) => {
      inside.onmessage = (e) => {
        const { __id, channelData, sampleRate, params } = e.data
        stats.live++
        stats.most = Math.max(stats.most, stats.live)
        try {
          inside.postMessage({ type: 'done', __id, channelData: renderChunk(channelData, sampleRate, params) })
        } catch (err) {
          inside.postMessage({ type: 'error', __id, message: err.message })
        } finally {
          stats.live--
        }
      }
    })
  }
}

/** workers/streamOpWorker.js: one stream op (src/audio/streamOps.js). `stats.made` counts the workers. */
export function inlineStreamOpWorker(stats = { made: 0 }) {
  return () => {
    stats.made++
    return pair(inside => serveStreamOps(inside))
  }
}
