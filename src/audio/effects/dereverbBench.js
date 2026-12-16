/**
 * Dereverb bench — whether the dev-only tuning section under the faceplate is
 * shown. It A/Bs the online WPE's prediction delay (2 ships / 4) and memory
 * (SHORT ~1.2 s ships / LONG ~12 s): on the owner's echo clip delay 2 with the
 * short memory cut into loud speech (moving notches, heard as phasing) where
 * delay 4 with the long memory did not, for ~0.5 dB less tail removed. The
 * shipping values apply when it is hidden; nothing here is saved.
 *
 * On in dev, and openable on a deployed build with
 * `localStorage['wavely:dereverb-bench'] = '1'` (the other benches' contract).
 * Guarded: Node has neither `localStorage` nor `import.meta.env`.
 */
export function isDereverbBenchVisible() {
  try {
    if (globalThis.localStorage?.getItem('wavely:dereverb-bench') === '1') return true
  } catch {
    // Storage access throws outright in some privacy modes; fall through.
  }
  return import.meta.env?.DEV === true
}
