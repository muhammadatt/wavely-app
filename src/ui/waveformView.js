import { ref } from 'vue'

/**
 * How the main view draws the audio: the waveform, or a spectrogram
 * (frequency up the side, brightness for level). Display only, and kept per
 * browser: someone hunting clicks across chapters wants it to stay.
 */
const VIEW_KEY = 'wavely:waveform-view'
const SCALE_KEY = 'wavely:spectral-scale'

function stored(key, allowed, fallback) {
  try {
    const v = localStorage.getItem(key)
    return allowed.includes(v) ? v : fallback
  } catch { return fallback }
}
function keep(key, value) {
  try { localStorage.setItem(key, value) } catch { /* private mode: not kept */ }
}

/** 'wave' | 'spectral' */
export const waveformView = ref(stored(VIEW_KEY, ['wave', 'spectral'], 'wave'))
/** 'log' | 'linear' */
export const spectralScale = ref(stored(SCALE_KEY, ['log', 'linear'], 'log'))

export function setWaveformView(view) {
  waveformView.value = view === 'spectral' ? 'spectral' : 'wave'
  keep(VIEW_KEY, waveformView.value)
}
export function toggleSpectralView() {
  setWaveformView(waveformView.value === 'spectral' ? 'wave' : 'spectral')
}
export function setSpectralScale(scale) {
  spectralScale.value = scale === 'linear' ? 'linear' : 'log'
  keep(SCALE_KEY, spectralScale.value)
}
