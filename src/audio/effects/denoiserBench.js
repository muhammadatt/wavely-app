/**
 * Spectral Denoise bench — whether the dev-only tuning section under the
 * faceplate is shown. It holds Leftover noise (the kernel's `smoothing`),
 * taken off the panel in December 2026 (owner): measured on a narration clip
 * it moved the pauses 0.8 dB and changed nothing audible at the default
 * Reduction, where the cut is even and leaves plain noise to smooth; only at
 * deep Reduction does it touch the twinkle (1.47 → 1.35 at 30 dB), and it
 * lifts the pauses ~2 dB doing it. The shipping value applies when it is
 * hidden, and saved settings still carry it: 100 since December 2026 (owner:
 * on other samples, low values cut in and out audibly in DELTA).
 *
 * On in dev, and openable on a deployed build with
 * `localStorage['wavely:denoiser-bench'] = '1'` (the VoxPressor bench's
 * contract). Guarded: Node has neither `localStorage` nor `import.meta.env`.
 */
export function isDenoiserBenchVisible() {
  try {
    if (globalThis.localStorage?.getItem('wavely:denoiser-bench') === '1') return true
  } catch {
    // Storage access throws outright in some privacy modes; fall through.
  }
  return import.meta.env?.DEV === true
}
