/**
 * What a worklet processor module expects of an AudioWorkletGlobalScope,
 * installed as this module loads: see workletHost.js, which imports it first.
 */
const registry = new Map()

/** Define what a processor module expects of an AudioWorkletGlobalScope. Idempotent. */
export function installWorkletGlobals(scope = globalThis) {
  if (scope.__wavelyWorkletHost) return
  scope.__wavelyWorkletHost = true
  scope.AudioWorkletProcessor = class AudioWorkletProcessor {
    constructor() {
      // Meters post here and the panel posts params; a render has neither.
      this.port = {
        onmessage: null, postMessage() {}, start() {}, close() {}, addEventListener() {}, removeEventListener() {},
      }
    }
  }
  scope.registerProcessor = (name, ctor) => {
    // A processor reaches the scope by more than one module (Scheps holds the
    // LA-2A's); the first registration stands, as in a worklet.
    if (!registry.has(name)) registry.set(name, ctor)
  }
  scope.currentFrame = 0
  scope.currentTime = 0
  if (!('sampleRate' in scope)) scope.sampleRate = 48000
}

/** The class registered under `name`, or undefined. */
export function registeredProcessor(name) {
  return registry.get(name)
}

installWorkletGlobals()
