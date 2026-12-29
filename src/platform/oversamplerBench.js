/**
 * DEV BUILDS ONLY: `await __wavelyOversamplerBench()` in the console times the
 * oversampler's two implementations on this machine's main thread — the JS
 * loops and the WebAssembly ones (dsp/halfband.wat) — on the compressors' 4x
 * profile. They give the same samples; which is faster depends on the
 * processor and the browser.
 */
import { Oversampler, COMPRESSOR_OVERSAMPLE, oversamplerHasWasm, oversamplerUsesWasm } from '../audio/dsp/oversample.js'

export function installOversamplerBench() {
  window.__wavelyOversamplerBench = async (seconds = 60) => {
    const block = 128
    const x = new Float32Array(block)
    for (let i = 0; i < block; i++) x[i] = Math.sin(i * 0.37) * 0.5
    const out = new Float32Array(block)
    const blocks = Math.round(seconds * 48000 / block)
    const time = (os) => {
      for (let k = 0; k < 3000; k++) { os.up(x, block); os.down(out, block) }
      const t = performance.now()
      for (let k = 0; k < blocks; k++) { os.up(x, block); os.down(out, block) }
      return performance.now() - t
    }
    const result = { seconds, js: [], wasm: [] }
    // Alternated, so a processor that changes speed part way does not favour one.
    for (let round = 0; round < 3; round++) {
      result.js.push(Math.round(time(new Oversampler(COMPRESSOR_OVERSAMPLE, { wasm: false }))))
      if (oversamplerHasWasm()) result.wasm.push(Math.round(time(new Oversampler(COMPRESSOR_OVERSAMPLE, { wasm: true }))))
      await new Promise(r => setTimeout(r, 0))
    }
    console.info(`[oversampler] ${seconds} s of mono at 48 kHz, 4x up and down, ms per run — JavaScript ${result.js.join(' / ')} · WebAssembly ${result.wasm.join(' / ') || 'not available'} · this page chose ${oversamplerUsesWasm() ? 'WebAssembly' : 'JavaScript'}`)
    return result
  }
}
