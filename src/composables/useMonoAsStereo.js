import { ref } from 'vue'

/**
 * Whether a mono file's LUFS is read as it plays from two speakers, which is
 * 3 dB higher than the one channel on its own (dsp/loudness.js).
 *
 * ON BY DEFAULT (owner, December 2026): a mono voice normalized to YouTube's
 * -14 on the one-channel reading plays at -11 once it is in a stereo video, and
 * Audacity's loudness normalizer counts it as stereo by default too.
 *
 * ONE SETTING FOR THE APP, kept per browser, shared by Loudness Normalize and
 * Statistics: held apart, the two could print different numbers for one file.
 * It is how a meter reads, not part of a file's or a preset's settings.
 */
const KEY = 'wavely:mono-as-stereo'

function stored() {
  try { return localStorage.getItem(KEY) !== 'off' } catch { return true }
}

const monoAsStereo = ref(stored())

function setMonoAsStereo(on) {
  monoAsStereo.value = on
  try { localStorage.setItem(KEY, on ? 'on' : 'off') } catch { /* private mode: not kept */ }
}

export function useMonoAsStereo() {
  return { monoAsStereo, setMonoAsStereo }
}
