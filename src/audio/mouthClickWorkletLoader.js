/**
 * Load the Mouth De-Click worklet module into an AudioContext or
 * OfflineAudioContext, once per context.
 *
 * `?worker&url` bundles mouthClickProcessor.js with what it imports from ./dsp/
 * into one self-contained chunk — see hfLimiterWorkletLoader.js for why a raw
 * asset URL will not do.
 */
import workletUrl from './mouthClickProcessor.js?worker&url'

const loadPromises = new WeakMap()

export function ensureMouthClickWorklet(context) {
  let promise = loadPromises.get(context)
  if (!promise) {
    promise = context.audioWorklet.addModule(workletUrl)
    loadPromises.set(context, promise)
  }
  return promise
}
