/**
 * The render worker's protocol (workers/renderWorker.js; tests run it
 * in-process). One chain per worker, fed in order:
 *
 *   → { type: 'open', stages, sampleRate, channels }     ← { type: 'ready' }
 *   → { type: 'block', channelData }  (transferred)      ← { type: 'out', channelData }  (transferred)
 *   ← { type: 'error', message }
 */
import { createWorkletChain } from './workletHost.js'

export function serveWorkletHost(scope, globals = globalThis) {
  let chain = null
  scope.onmessage = async (e) => {
    const msg = e.data
    try {
      if (msg.type === 'open') {
        chain = await createWorkletChain(msg.stages, msg.sampleRate, msg.channels, globals)
        scope.postMessage({ type: 'ready' })
      } else if (msg.type === 'block') {
        if (!chain) throw new Error('The render worker was sent audio before a chain')
        const channelData = chain.process(msg.channelData)
        scope.postMessage({ type: 'out', channelData }, channelData.map(d => d.buffer))
      }
    } catch (err) {
      scope.postMessage({ type: 'error', message: String(err?.message ?? err) })
    }
  }
}
