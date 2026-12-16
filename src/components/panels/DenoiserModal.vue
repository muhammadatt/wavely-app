<script setup>
/**
 * Spectral Denoise (prototype) — a browser-only noise-profile denoiser.
 *
 * TWO SCREENS (owner, December 2026, after VoiceRx's analyse-then-results):
 * the NOISE screen — the NOISE FROM card: SELECTION / AUTO / ADAPTIVE tiles,
 * the Learn button, a status line and a strip of the whole file showing where
 * the noise was heard — shows while there is no noise to work from (no
 * profile, not ADAPTIVE) and whenever the user goes back to it ("Noise
 * profile" on the other screen); it is left by Continue, never by itself. The
 * REDUCE screen: the spectrum, with THRESH and the NOISE / ECHO (/ REVERB) faders beside
 * it, each moving its own area, and under it what they measurably do, the
 * NOISE PROFILE card (the status line and the button back) and a slim IN / OUT
 * pair in a well. THRESH is the first fader, in its own colour, and draws its
 * line on the display (owner, December 2026).
 * Leftover noise (Smoothing) is off the panel, in a dev-only BENCH under the
 * faceplate (denoiserBench.js: it did nothing audible at the default Reduction). The meters were tall
 * ladders at both ends of the row and could not show what this plugin does —
 * its work sits at −50 to −90 dBFS and both read the speech's level — so they
 * are small, and read down to −90 so a pause shows its drop. DELTA stays in
 * the window header, where every plugin has it.
 * Everything it measures or renders is the composable's (useDenoiser.js); this
 * file draws.
 */
import { computed, ref, watch } from 'vue'
import { useDenoiser, VOICE_LOSS_TOUCH_DB, VOICE_LOSS_WARN_DB } from '../../composables/useDenoiser.js'
import { DENOISER_DEFAULTS } from '../../audio/effects/denoiser.js'
import { distanceMixFor } from '../../audio/denoiserProcessor.js'
import { useEditorState } from '../../composables/useEditorState.js'
import { isDenoiserBenchVisible } from '../../audio/effects/denoiserBench.js'
import LevelMeter from '../meters/LevelMeter.vue'
import FloatingWindow from './FloatingWindow.vue'
import DenoiseSpectrum from './denoiser/DenoiseSpectrum.vue'
import ModulaFader from '../modula/ModulaFader.vue'
import NoiseStrip from './denoiser/NoiseStrip.vue'
import { usePluginWindow } from '../../composables/usePluginWindow.js'
import { DEV_TUNING_PANELS } from '../../devFlags.js'

defineProps({ z: { type: Number, default: 500 } })

const {
  reduction, threshold, smoothing, reverb, distance, roomDecay, roomFloor, roomFall, echoStart, transients, noiseDrop, depthLimited, voiceLoss, voiceLossBusy, noiseSource, noiseStrip, stripPlayhead, selectionNoiseCheck, engaged, delta, learning,
  profile, profileStatus, profileBandsDb,
  inputLevels, outputLevels, reductionDb, inBandsDb,
  toggleEngaged, toggleDelta, setReduction, setThreshold, setSmoothing, setReverb, setDistance, setRoomFloor, setRoomFall, setEchoStart, setTransients, setNoiseSource,
  learn, apply, teardown, closeModal,
} = useDenoiser()
const { state } = useEditorState()

const { isPlaying, togglePlayback, close, applyAndClose } = usePluginWindow({
  engaged,
  toggle: toggleEngaged,
  apply,
  teardown,
  closeModal,
})

const ACCENT = '#e8a33d'
/** The dev-only tuning bench under the faceplate (denoiserBench.js). */
const showBench = isDenoiserBenchVisible()
const benchOpen = ref(false)
const METER_LEN = 110
const METER_FLOOR_DB = -90
const D = DENOISER_DEFAULTS
/**
 * One STFT hop (512 samples) at the active file's rate, ms: the Echo start
 * bench row's step. The kernel rounds the start to whole hops at that rate.
 */
const hopMs = computed(() => 512 / ((noiseStrip.value?.sampleRate || 44100) / 1000))
/** The hops the kernel runs for the stored start (46 ms = the shipping 50 ms, as toKernelParams maps it). */
const echoStartHops = computed(() => {
  const ms = echoStart.value === D.echoStart ? 50 : echoStart.value
  return Math.max(1, Math.round(ms / hopMs.value))
})
/** Engraved beside the faders. */
const SENS_MARKS = [{ value: 12, label: '+12' }, { value: 6, label: '+6' }, { value: 0, label: '0' }, { value: -6, label: '−6' }]
const REDUCTION_MARKS = [{ value: 60, label: '60' }, { value: 40, label: '40' }, { value: 20, label: '20' }, { value: 0, label: '0' }]
const ROOM_MARKS = [{ value: 100, label: '100' }, { value: 50, label: '50' }, { value: 0, label: '0' }]
/**
 * Both faders run DOWNWARD (owner, December 2026): 0 / −6 at the top, the
 * most at the bottom, so pulling either down cleans harder and moves the same
 * way as the noise sinking on the display. A reversed linear taper on the
 * kit's ModulaFader — the cap, the marks, a drag, the wheel and the arrow keys
 * all follow the travel (up moves the cap up, which is less). Up-is-more had
 * to stay while the dashed Sensitivity line on the plot rose with the fader;
 * that line is gone.
 */
const downwardTaper = (min, max) => Object.freeze({
  toPct: v => (max - v) / (max - min),
  fromPct: p => max - p * (max - min),
})
const REDUCTION_TAPER = downwardTaper(0, 60)
const ROOM_TAPER = downwardTaper(0, 100)
/**
 * DISTANCE (dev only, December 2026): the Dereverb plugin's online WPE on this
 * plugin's own STFT, before the noise gain — so the noise is learned from the
 * file as it is, whatever DISTANCE is set to. Downward like the others.
 * SHOWN AS REVERB (owner, December 2026): it takes the room's reverberation
 * off the voice while it speaks, ECHO the tail after words — two jobs, two
 * plain names. Panel only: the param, ids and `data-help` keep `distance`.
 */
const showDistance = DEV_TUNING_PANELS
const DISTANCE_MARKS = ROOM_MARKS
/** The faders' slim strip (owner, December 2026: four kit-width faders took
 *  ~330 px from the display): a 32 px slot with a 20 px scale, 11 px readouts. */
const FADER_THICKNESS = 32
const FADER_MARK_W = 20
/** THRESH's colour: its well, caption and the THRESH line on the display. */
const THRESH_COLOUR = '#f2f4f5'
const DISTANCE_TAPER = ROOM_TAPER

const TILES = [
  { value: 'selection', label: 'SELECTION', hint: '', title: 'Learn the noise from a stretch you select that has no speech in it' },
  { value: 'auto', label: 'AUTO', hint: '', title: 'Learn the noise from the pauses: up to 2 s of the quietest steady noise in the file' },
  { value: 'adaptive', label: 'ADAPTIVE', hint: '', title: 'No fixed profile: follow the noise level as it rises and falls' },
]

const sampleRate = computed(() => state.currentFile?.sampleRate ?? 44100)

const clock = (t, cs = false) => {
  const m = Math.floor(t / 60)
  const sec = t - m * 60
  return cs
    ? `${m}:${sec.toFixed(2).padStart(5, '0')}`
    : `${m}:${String(Math.floor(sec)).padStart(2, '0')}`
}
const spanText = sp => `${clock(sp.start, true)} – ${clock(sp.end, true)}`
const db = v => `${Math.round(v)} dBFS`

/** The selection is the stretch already learned: nothing new to learn from it. */
const selectionIsLearned = computed(() => {
  const s = noiseStrip.value
  if (!s?.selection || !s.learnedSpan) return false
  return Math.abs(s.selection.start - s.learnedSpan.start) < 1e-3
    && Math.abs(s.selection.end - s.learnedSpan.end) < 1e-3
})

/** AUTO: the quietest frames' columns, counted as runs — the pauses they came from. */
const pauseCount = computed(() => {
  const q = noiseStrip.value?.quiet
  if (!q) return 0
  let n = 0
  for (let i = 0; i < q.length; i++) if (q[i] > 0 && !(q[i - 1] > 0)) n++
  return n
})

/**
 * The card's one button: SELECTION learns the selection (when it is not what
 * was learned) or relearns the learned stretch once the plugins ahead have
 * changed; AUTO relearns only then. ADAPTIVE has nothing to learn.
 */
const learnButton = computed(() => {
  const st = profileStatus.value
  const kind = noiseSource.value
  if (kind === 'adaptive') return null
  if (kind === 'selection') {
    const sel = noiseStrip.value?.selection
    // The stretch as it was learned (the profile's own record): the strip
    // stops drawing it once the file's length changes, but it can still be relearned.
    const learned = Number.isFinite(st.start) && Number.isFinite(st.end) ? { start: st.start, end: st.end } : null
    if (st.kind === 'stale' && (!sel || selectionIsLearned.value)) {
      return {
        label: 'Relearn',
        primary: false,
        disabled: !learned && !sel,
        title: 'Learn the same stretch again, as it now reaches this plugin',
        run: () => learn('selection', learned ?? sel),
      }
    }
    if (sel && selectionIsLearned.value) return null
    return {
      label: 'Learn from selection',
      primary: true,
      disabled: !sel,
      title: !sel ? 'Select a second or two with no speech in it first'
        : selectionNoiseCheck.value?.kind === 'speech' ? 'The selection holds speech: learning from it would take voice out with the noise'
          : 'Learn the noise from the selected stretch',
      run: () => learn('selection'),
    }
  }
  if (st.kind === 'stale' || st.kind === 'none') {
    return { label: st.kind === 'none' ? 'Learn' : 'Relearn', primary: false, title: 'Learn the noise from the quietest steady noise in the file', run: () => learn('auto') }
  }
  return null
})

/**
 * The status line: ONE plain sentence, its details in the tooltip (`detail`).
 * It printed four facts in a row ("Learned from the quietest 10% · 0.6 s across
 * 20 pauses · −61 dBFS, 46 dB under the speech") with the file's span beside
 * it, unexplained. The detail stays visible only when the line says something
 * to DO or warns — a warning is never hidden in a tooltip.
 */
const status = computed(() => {
  const st = profileStatus.value
  const kind = noiseSource.value
  const through = labels => (labels?.length ? ` · heard after ${labels.join(' → ')}` : '')
  if (st.kind === 'learning') return { title: 'Learning the noise…', sub: st.step ? `rendering ${st.step}` : '', show: !!st.step }
  if (kind === 'adaptive') {
    return {
      title: 'Following the noise as it changes',
      sub: st.noiseDb != null ? `currently ${db(st.noiseDb)}`
        : st.seeded ? 'starts from the learned profile; play to see it' : 'nothing to learn; play to see it',
      ready: true,
    }
  }
  if (st.kind === 'stale') {
    return { title: 'The plugins before this one have changed', sub: 'Relearn to hear the noise as it now reaches this plugin', warn: true, ready: true, show: true }
  }
  if (kind === 'selection') {
    const sel = noiseStrip.value?.selection
    // Before Learn: say what is wrong with the selection while it can still be
    // changed, not after the profile is learned from it.
    const check = sel && !selectionIsLearned.value ? selectionNoiseCheck.value : null
    if (check?.kind === 'speech') {
      return {
        title: 'Selection may include some voice',
        sub: 'Selection should only contain noise for best results.',
        warn: true, show: true,
      }
    }
    if (check?.kind === 'long') {
      return {
        title: `The selection is ${Math.round(check.seconds)} s long`,
        sub: 'a second or two of room tone is enough',
        warn: true, show: true,
      }
    }
    if (st.kind === 'none') {
      return {
        title: 'Select a second or two with no speech, then Learn',
        sub: sel ? `selected now ${spanText(sel)}` : 'nothing selected yet',
        show: true,
      }
    }
    if (st.kind === 'weak') {
      return {
        title: 'This may not be steady noise',
        sub: `learned from ${spanText(st)}: it may hold speech. Select room tone only, or try Adaptive`,
        warn: true, ready: true, show: true,
      }
    }
    return {
      title: `Noise learned from ${spanText(st)}`,
      sub: `${db(st.noiseDb)}${through(st.upstreamLabels)}`,
      ready: true,
    }
  }
  if (st.kind === 'none') {
    return { title: 'Not learned yet', sub: 'switch the plugin on to find the quietest steady noise in the file', show: true }
  }
  const n = pauseCount.value
  const from = n > 0 ? `${n} ${n === 1 ? 'pause' : 'pauses'}` : 'the quietest steady noise'
  if (st.kind === 'weak') {
    const hz = st.worstGapHz >= 1000 ? `${st.worstGapHz / 1000} kHz` : `${st.worstGapHz} Hz`
    const w = {
      unsteady: ['No steady pauses found', 'the gaps are too short or full of echo. Try Adaptive'],
      mixed: ['The quiet parts aren’t steady noise', 'speech or a changing noise got in. Try Selection or Adaptive'],
      close: [`The noise comes within ${Math.round(st.worstGapDb)} dB of the voice`, `around ${hz}: reducing it will cost some voice`],
      gap: [`Only ${Math.round(st.gapDb)} dB under the speech`, 'few clean pauses. Try Selection'],
    }[st.why] ?? ['The noise profile may be unreliable', '']
    // The tooltip also names the plugins the noise was heard through.
    return { title: w[0], sub: w[1], tip: `${w[0]}: ${w[1]}${through(st.upstreamLabels)}`, warn: true, ready: true, show: true }
  }
  const secs = (st.frames * 512) / (st.sampleRate || 44100)
  return {
    title: `Noise learned from ${from}`,
    sub: `${secs.toFixed(1)} s of the quietest steady noise in the file · ${db(st.noiseDb)}, ${Math.round(st.gapDb)} dB under the speech${through(st.upstreamLabels)}`,
    ready: true,
  }
})

/**
 * The noise level the kernel works from (learned, or ADAPTIVE's live
 * estimate) — the corner readout. null until there is one.
 */
const noiseLevel = computed(() => {
  const st = profileStatus.value
  const n = noiseSource.value === 'adaptive' ? st.noiseDb : (st.kind === 'none' || st.kind === 'learning' ? null : st.noiseDb)
  return n == null || !Number.isFinite(n) ? null : n
})

/**
 * WHAT REDUCTION DOES, the RESULT under the faders: where the noise ends up, MEASURED at
 * these settings (noiseDrop) — never noise − Reduction, which the gain rule
 * may not reach (Sensitivity 0 / Reduction 60 ≈ 39 dB). It sat in the corner
 * over the spectrum as "−61 → −71 dBFS", far from the knob and read as a
 * second, unrelated number. Amber, with a pointer to Sensitivity, when it
 * falls well short of the knob (depthLimited).
 */
const reductionResult = computed(() => {
  const drop = noiseDrop.value
  if (drop == null) return null
  const n = noiseLevel.value
  // Before and after on one line: the level worked from sat on its own in the
  // corner above the spectrum and read as a second, unrelated number.
  const dbfs = v => `${v < 0 ? '−' : ''}${Math.abs(Math.round(v))}`
  const text = n == null ? `−${Math.round(drop)} dB` : `${dbfs(n)} → ${dbfs(n - drop)} dBFS`
  const limited = depthLimited.value != null
  return {
    text,
    // Always shown once measured, so the line never pops in and out: how much
    // of the Reduction asked for the noise actually gets. Amber when well short.
    depth: `${Math.round(drop)} of ${Math.round(reduction.value)} dB`,
    limited,
    title: limited
      ? `The noise goes down ${Math.round(drop)} dB of the ${Math.round(reduction.value)} asked for. Raise THRESH to go deeper.`
      : `The noise goes down ${Math.round(drop)} dB at these settings.`,
  }
})

/**
 * The other half of the trade-off: the settings' mean cut on the voice
 * (useDenoiser's voiceLoss), green / amber / red at VOICE_LOSS_TOUCH_DB and
 * VOICE_LOSS_WARN_DB (reasoned). Dimmed while a newer measurement runs.
 */
const voiceResult = computed(() => {
  const v = voiceLoss.value
  if (!v || v.totalDb == null) {
    return { value: voiceLossBusy.value ? 'measuring…' : '—', level: 'quiet', title: 'How much the settings cut into the voice' }
  }
  const d = v.totalDb
  const shown = d < 0.05 ? '0.0' : `−${d.toFixed(1)}`
  return {
    value: `${shown} dB`,
    level: d >= VOICE_LOSS_WARN_DB ? 'warn' : d >= VOICE_LOSS_TOUCH_DB ? 'touch' : 'ok',
    busy: voiceLossBusy.value,
    title: `On average the voice is cut ${d.toFixed(1)} dB where it stands well above the noise (measured on a sample of ${state.selection ? 'the selection' : 'the file'}). The red at the top of the display shows where. Lower THRESH or move NOISE back up to cut less.`,
  }
})

/**
 * ROOM's half of RESULT: how far the room's tail came down on the sample
 * (useDenoiser's voiceLoss.roomDb — the energy of the cells the predicted tail
 * owns, before and after), and the decay it was predicted with.
 */
const roomResult = computed(() => {
  const d = voiceLoss.value?.roomDb
  const decay = roomDecay.value?.decayS
  const decayText = decay != null
    ? `The room's decay was measured at ${decay.toFixed(2)} s.`
    : 'The room\'s decay is not measured yet (or the file has too few clear word endings to tell), so 0.4 s is assumed.'
  if (d == null) return { value: voiceLossBusy.value ? 'measuring…' : '—', busy: voiceLossBusy.value, title: decayText }
  // TAKEN OF REACHABLE (owner, December 2026), as REACHED reads the noise:
  // what these settings take off the echo moments, of what ECHO 100 would.
  const m = Math.max(d, voiceLoss.value?.roomMaxDb ?? d)
  const f = x => (x < 0.05 ? '0.0' : x.toFixed(1))
  return {
    value: `${f(d)} of ${f(m)} dB`,
    busy: voiceLossBusy.value,
    title: `${reverb.value > 0 ? '' : 'ECHO is off. '}The moments after words where ECHO predicts echo come down ${f(d)} dB${reverb.value > 0 ? '' : ' (from the noise cut alone)'}; at ECHO 100 they would come down ${f(m)} dB, the most ECHO can take on this material (measured on a sample of ${state.selection ? 'the selection' : 'the file'}). The violet area on the display is the rest still available. ${decayText} It only lowers the late tail; the room's colour stays.`,
  }
})

/**
 * ROOM on the spectrum: the echo per band before and after the cut, from the
 * same measurement (voiceLoss.roomBandsDb). Shown at ECHO 0 too (owner,
 * December 2026): the whole area available, before the fader moves.
 */
const roomBands = computed(() => voiceLoss.value?.roomBandsDb ?? null)
/** ECHO's area (owner, December 2026: on REVERB's footing): the predicted tail per band, ECHO's depth taken off in DenoiseSpectrum. */
const echoTailBands = computed(() => voiceLoss.value?.echoTailBandsDb ?? null)
const roomKeyTitle = computed(() => {
  if (!echoTailBands.value) return 'The echo ECHO can still take off, once measured'
  return 'The echo ECHO aims at, on average where its predicted tail stands over the noise: the violet area runs from where ECHO’s depth leaves it now down to the noise, so it shrinks as you raise ECHO and is gone at 100; the dashed line is where it started. It is the echo ECHO targets, not the drop you will measure: RESULT’s ECHO row is that'
})

/**
 * REVERB (DISTANCE, dev) on the spectrum: the reverberation the WPE filter
 * can take off, from the same measurement (voiceLoss.distanceBandsDb); the
 * fader's share is applied in DenoiseSpectrum, so a move needs no re-measure.
 */
const reverbBands = computed(() => voiceLoss.value?.distanceBandsDb ?? null)
const reverbKeyTitle = computed(() => {
  if (!reverbBands.value) return 'The reverberation REVERB can still take off, once measured'
  return 'The reverberation REVERB can still take off, on average where it stands over the noise: the blue area runs from where REVERB leaves it now down to the noise, so it shrinks as you raise REVERB and is gone at 100; the dashed line is where it started. Measured on a short sample, while the filter is still learning the room, so on a long file it takes a little more'
})

/**
 * The display's layers, each turned on or off by clicking its legend key
 * (owner, December 2026), kept per browser. INPUT is not one: it shows only
 * while playing. The dashed line where the noise started is part of NOISE.
 */
const LAYERS_KEY = 'wavely:denoiser-layers'
const LAYER_IDS = ['thresh', 'noise', 'echo', 'reverb', 'voice']
function readLayers() {
  const out = Object.fromEntries(LAYER_IDS.map(id => [id, true]))
  try {
    const saved = JSON.parse(localStorage.getItem(LAYERS_KEY) ?? '{}')
    for (const id of LAYER_IDS) if (saved?.[id] === false) out[id] = false
  } catch { /* unreadable: all shown */ }
  return out
}
const layers = ref(readLayers())
function toggleLayer(id) {
  layers.value = { ...layers.value, [id]: !layers.value[id] }
  try { localStorage.setItem(LAYERS_KEY, JSON.stringify(layers.value)) } catch { /* private mode: not kept */ }
}
const legendKeys = computed(() => [
  { id: 'thresh', key: 'is-thresh', label: 'THRESH', title: "The THRESH fader's line: sound under it counts as noise. It moves with the fader" },
  { id: 'noise', key: 'is-leak', label: 'NOISE', title: 'Where these settings put the noise, measured: it sinks as NOISE goes down or THRESH goes up; the dashed line is where it started' },
  ...(showDistance ? [{ id: 'reverb', key: 'is-reverb', label: 'REVERB', title: reverbKeyTitle.value, idle: !reverbBands.value }] : []),
  { id: 'echo', key: 'is-room', label: 'ECHO', title: roomKeyTitle.value, idle: !echoTailBands.value },
  { id: 'voice', key: 'is-voice', label: 'VOICE LOST', title: 'How much these settings cut into the voice, per frequency, in the strip above the plot' },
])

/**
 * The window is resizable: a drag's extra height goes to the spectrum and the
 * faders beside it (one height, so the fader's travel stays level with the plot).
 */
const PLOT_H = 180
/** Both screens' height (the reduce screen's, bench hidden), so Preview / Apply never jump. */
const BODY_MIN_H = 378
const heightDelta = ref(0)
const plotH = computed(() => PLOT_H + heightDelta.value)
/**
 * The kit's console fader (ModulaFader, as the Cambridge Inflator's and
 * PHATaSS's) — the basic fill slider stood here for a while and went back
 * once the cards were flat (owner, December 2026); a one-off slim fader stood
 * here first and matched no other plugin. Its slot is sized so caption +
 * readout + slot end level with the spectrum's bottom edge.
 */
const FADER_LEN_AT_REST = 198
const faderLen = computed(() => FADER_LEN_AT_REST + heightDelta.value)

/** The NOISE PROFILE card's chip: where the noise comes from. */
const sourceLabel = computed(() => TILES.find(t => t.value === noiseSource.value)?.label ?? '')

/** What the spectrum says while it has nothing to draw. */
/** INPUT is drawn while the transport plays through the plugin, with the picture up. */
const liveSpectrum = computed(() => isPlaying.value && engaged.value && !spectrumMessage.value)

const spectrumMessage = computed(() => {
  if (!engaged.value) return 'Turn the plugin on to see what is removed'
  if (needsProfile.value) return noiseSource.value === 'selection'
    ? 'Select a stretch of room tone and press Learn from selection'
    : 'No noise learned yet'
  return ''
})

/** Learned with no profile: nothing to apply yet. */
const needsProfile = computed(() => noiseSource.value !== 'adaptive' && !profile.value && !learning.value)

/**
 * Which screen: the NOISE screen while there is nothing to work from, and
 * whenever the user goes back to it; left only by Continue (an AUTO learn
 * runs by itself on turn-on, and its result — where the pauses were, a
 * warning — is worth a look before reducing).
 */
const hasNoise = computed(() => noiseSource.value === 'adaptive' || (!!profile.value && !learning.value))
const setupOpen = ref(!hasNoise.value)
watch(hasNoise, (ok) => { if (!ok) setupOpen.value = true })
const openSetup = () => { setupOpen.value = true }
const closeSetup = () => { if (hasNoise.value) setupOpen.value = false }

const fmtDb = v => `${v.toFixed(0)} dB`
const fmtSignedDb = v => `${v > 0 ? '+' : ''}${v.toFixed(0)} dB`
const fmtRoom = v => v.toFixed(0)
const fmtPct = v => `${Math.round(v)}`
</script>

<template>
  <FloatingWindow
    window-id="spectral-denoise"
    :z="z"
    :width="820"
    resizable
    :max-height-delta="320"
    @update:height-delta="heightDelta = $event"
    :accent="ACCENT"
    design="modula"
    brand-lead="SPECTRAL"
    brand-tail="DENOISE"
    :engaged="engaged"
    show-delta
    :delta="delta"
    :delta-disabled="!engaged"
    delta-title="Hear only the noise being removed"
    show-preview
    previewable
    :previewing="isPlaying"
    show-apply
    :apply-disabled="!engaged || learning || (needsProfile && noiseSource === 'selection')"
    :apply-disabled-hint="learning ? 'Learning the noise…'
      : !engaged ? 'Turn Spectral Denoise on to apply it'
        : 'Learn a noise profile first'"
    @toggle-engaged="toggleEngaged"
    @toggle-delta="toggleDelta"
    @toggle-preview="togglePlayback"
    @apply="applyAndClose"
    @close="close"
  >

    <div class="dn-body" :style="{ minHeight: `${BODY_MIN_H + heightDelta}px` }">
      <template v-if="setupOpen">
      <div class="dn-setup-head">
        <span class="dn-caption">FIND THE NOISE</span>
        <span class="dn-setup-text">Choose where the plugin learns your background noise. Then set how far to turn it down.</span>
      </div>
      <div class="dn-source">
        <div class="dn-source-row">
          <span class="dn-caption">NOISE FROM</span>
          <div class="dn-tiles" role="radiogroup" aria-label="Noise from" data-help="noise-from">
            <button
              v-for="t in TILES" :key="t.value"
              type="button" role="radio"
              class="dn-tile" :class="{ 'is-on': noiseSource === t.value }"
              :aria-checked="String(noiseSource === t.value)"
              :title="t.title"
              @click="setNoiseSource(t.value)"
            >
              <span class="dn-led" />
              <span class="dn-tile-label">{{ t.label }}</span>
              <span v-if="t.hint" class="dn-tile-hint">{{ t.hint }}</span>
            </button>
          </div>
          <span class="dn-spacer" />
          <button
            v-if="learnButton"
            data-help="learn"
            type="button"
            class="dn-learn" :class="{ 'is-primary': learnButton.primary }"
            :disabled="learning || learnButton.disabled"
            :title="learnButton.title"
            @click="learnButton.run()"
          >{{ learning ? 'Learning…' : learnButton.label }}</button>
        </div>

        <div class="dn-status" data-help="status" :class="{ 'is-warn': status.warn }">
          <span class="dn-status-led" :class="{ 'is-on': status.ready, 'is-warn': status.warn }" />
          <span class="dn-status-text" :title="status.tip ?? (status.sub ? `${status.title}: ${status.sub}` : status.title)"><b>{{ status.title }}</b><span v-if="status.show && status.sub"> · {{ status.sub }}</span></span>
        </div>

        <div class="dn-strip" data-help="strip">
          <NoiseStrip :strip="noiseStrip" :playhead="stripPlayhead" :kind="noiseSource" :accent="ACCENT" :learning="learning" />
        </div>
      </div>

      <div class="dn-setup-foot">
        <button
          data-help="continue" type="button" class="dn-learn is-primary"
          :disabled="!hasNoise"
          :title="hasNoise ? 'Set how far the noise is turned down'
            : noiseSource === 'selection' ? 'Learn the noise from a selection first'
              : learning ? 'Learning the noise…' : 'Turn the plugin on to learn the noise first'"
          @click="closeSetup"
        >Continue →</button>
      </div>
      </template>
      <template v-else>
      <div class="dn-scope">
        <div class="dn-spectrum-row">
        <div class="dn-faders">
        <div class="dn-thresh-fader" data-help="threshold">
          <!-- THRESH, apart from the amounts (owner, December 2026): it decides
               what counts as noise, drawn as the THRESH line on the display.
               Its own well colour, and it runs UP (+12 at the top) so the
               fader and its line move the same way; NOISE / ECHO / REVERB run
               down. It sat on the NOISE PROFILE card for a while and was easy
               to miss. -->
          <ModulaFader
            label="THRESH" aria-label="Threshold"
            :model-value="threshold" :min="-6" :max="12" :step="1"
            :default-value="D.threshold" :format-value="fmtSignedDb"
            :marks="SENS_MARKS" :unity="0" :length="faderLen" :thickness="FADER_THICKNESS" :mark-width="FADER_MARK_W" readout-size="sm" :readout-min-width="46"
            :disabled="!engaged"
            title="Threshold: how loud a sound can be and still count as noise — the THRESH line on the display. Higher catches more noise, and more of the voice. Double-click to reset"
            @update:model-value="setThreshold"
          />
        </div>
        <div data-help="reduction">
          <!-- Shown as NOISE (owner, December 2026): it sets the noise's depth
               alone since ECHO took a depth of its own; the code keeps
               `reduction` and data-help="reduction". -->
          <ModulaFader
            label="NOISE" aria-label="Noise"
            :model-value="reduction" :min="0" :max="60" :step="1"
            :default-value="D.reduction" :format-value="fmtDb"
            :marks="REDUCTION_MARKS" :taper="REDUCTION_TAPER" :length="faderLen" :thickness="FADER_THICKNESS" :mark-width="FADER_MARK_W" readout-size="sm" :readout-min-width="46"
            :disabled="!engaged"
            title="Noise: how far the noise is turned down (the echo has its own depth on ECHO). Double-click to reset"
            @update:model-value="setReduction"
          />
        </div>
        <div v-if="showDistance" data-help="distance" data-bench>
          <ModulaFader
            label="REVERB" aria-label="Reverb"
            :model-value="distance" :min="0" :max="100" :step="1"
            :default-value="D.distance" :format-value="fmtRoom"
            :marks="DISTANCE_MARKS" :taper="DISTANCE_TAPER" :length="faderLen" :thickness="FADER_THICKNESS" :mark-width="FADER_MARK_W" readout-size="sm" :readout-min-width="46"
            :disabled="!engaged"
            title="Reverb (dev): takes the room's reverberation off the voice while it speaks (the Dereverb plugin's online WPE), before the noise cut; ECHO turns down the tail after words. It learns the room as it plays. 0 leaves it alone. Double-click to reset"
            @update:model-value="setDistance"
          />
        </div>
        <div data-help="room">
          <ModulaFader
            label="ECHO" aria-label="Echo"
            :model-value="reverb" :min="0" :max="100" :step="1"
            :default-value="D.reverb" :format-value="fmtRoom"
            :marks="ROOM_MARKS" :taper="ROOM_TAPER" :length="faderLen" :thickness="FADER_THICKNESS" :mark-width="FADER_MARK_W" readout-size="sm" :readout-min-width="46"
            :disabled="!engaged"
            title="Echo: how far the room's echo tail is turned down, with its own depth whatever NOISE is set to. 0 leaves it alone. Double-click to reset"
            @update:model-value="setReverb"
          />
        </div>
        </div>
        <div class="dn-display">
          <div class="dn-legend">
            <div class="dn-keys" :class="{ 'is-dense': showDistance }">
              <span :class="{ 'is-idle': !liveSpectrum }" title="While playing: the sound coming in right now"><i class="dn-key is-now" />INPUT</span>
              <button
                v-for="k in legendKeys" :key="k.id" type="button" class="dn-toggle"
                :class="{ 'is-idle': k.idle, 'is-off': !layers[k.id] }"
                :aria-pressed="layers[k.id] ? 'true' : 'false'"
                :title="`${k.title}. Click to ${layers[k.id] ? 'hide' : 'show'} it`"
                @click="toggleLayer(k.id)"
              ><i class="dn-key" :class="k.key" />{{ k.label }}</button>
            </div>
          </div>
        <div class="dn-spectrum" data-help="spectrum">
          <DenoiseSpectrum
            :profile-db="profileBandsDb"
            :sample-rate="sampleRate"
            :accent="ACCENT"
            :height="plotH"
            :message="spectrumMessage"
            :threshold="threshold"
            :threshold-colour="THRESH_COLOUR"
            :layers="layers"
            :voice-loss-db="voiceLoss?.bandsDb ?? null" :voice-busy="voiceLossBusy"
            :noise-drop-db="noiseDrop"
            :live-in-db="liveSpectrum ? inBandsDb : null"
            :room-before-db="roomBands?.before ?? null"
            :room-after-db="roomBands?.after ?? null"
            :room-max-db="roomBands?.max ?? null"
            :echo-tail-db="echoTailBands?.before ?? null"
            :echo-amount="reverb"
            :reverb-before-db="showDistance ? reverbBands?.before ?? null : null"
            :reverb-after-db="showDistance ? reverbBands?.after ?? null : null"
            :reverb-mix="distanceMixFor(distance)"
          />
        </div>
        </div>
        </div>
      </div>

      <!-- Three cards: what the settings do, the noise they work from (and the
           way back to it), the levels. -->
      <div class="dn-controls">
        <section class="dn-card dn-result" :title="reductionResult?.title" role="status">
          <header class="dn-card-head"><span class="dn-caption">RESULT</span></header>
          <dl class="dn-rows">
            <div class="dn-row" data-help="floor" :class="{ 'is-limited': reductionResult?.limited }">
              <dt>Noise</dt>
              <dd>{{ reductionResult?.text ?? '—' }}</dd>
            </div>
            <div class="dn-row is-sub" :class="{ 'is-limited': reductionResult?.limited }">
              <dt>Reached</dt>
              <dd>{{ reductionResult?.depth ?? '—' }}</dd>
            </div>
            <div
              class="dn-row dn-voice" data-help="voice-loss"
              :class="[`is-${voiceResult.level}`, { 'is-busy': voiceResult.busy }]" :title="voiceResult.title"
            >
              <dt>Voice</dt>
              <dd>{{ voiceResult.value }}</dd>
            </div>
            <div
              class="dn-row dn-room" data-help="room-result"
              :class="{ 'is-sub': !(reverb > 0), 'is-busy': roomResult.busy }" :title="roomResult.title"
            >
              <dt>Echo</dt>
              <dd>{{ roomResult.value }}</dd>
            </div>
          </dl>
        </section>
        <section class="dn-card dn-profile">
          <header class="dn-card-head">
            <span class="dn-caption">NOISE PROFILE</span>
            <span class="dn-source-chip">{{ sourceLabel }}</span>
            <span class="dn-spacer" />
            <button
              data-help="noise-profile" type="button" class="dn-back" :class="{ 'is-warn': status.warn }"
              title="Go back to where the noise is learned: change the source, or learn it again"
              @click="openSetup"
            >CHANGE</button>
          </header>
          <div class="dn-status" data-help="status" :class="{ 'is-warn': status.warn }">
            <span class="dn-status-led" :class="{ 'is-on': status.ready, 'is-warn': status.warn }" />
            <span class="dn-status-text" :title="status.tip ?? (status.sub ? `${status.title}: ${status.sub}` : status.title)"><b>{{ status.title }}</b></span>
          </div>
        </section>
        <section class="dn-card dn-io">
          <header class="dn-card-head"><span class="dn-caption">LEVELS</span></header>
          <div data-help="in-meter">
            <LevelMeter variant="modula" slim label="IN" label-side="start" orientation="horizontal" :levels="inputLevels" :height="METER_LEN" :floor-db="METER_FLOOR_DB" :show-scale="false" />
          </div>
          <div data-help="out-meter">
            <LevelMeter variant="modula" slim label="OUT" label-side="start" orientation="horizontal" :levels="outputLevels" :height="METER_LEN" :floor-db="METER_FLOOR_DB" :show-scale="false" />
          </div>
        </section>
      </div>
      <div v-if="showBench" class="dn-bench-wrap" data-bench>
        <button
          type="button" class="dn-bench-toggle" :aria-expanded="benchOpen"
          title="Dev-only tuning"
          @click="benchOpen = !benchOpen"
        >BENCH {{ benchOpen ? '▴' : '▾' }}</button>
        <label v-if="benchOpen" class="dn-bench-row" title="Leftover noise (smoothing): double-click to reset">
          <span class="dn-bench-label">Leftover noise</span>
          <input
            type="range" min="0" max="100" step="1" :value="smoothing" :disabled="!engaged"
            @input="setSmoothing(+$event.target.value)" @dblclick="setSmoothing(D.smoothing)"
          >
          <span class="dn-bench-value">{{ fmtPct(smoothing) }}</span>
        </label>
        <label
          v-if="benchOpen" class="dn-bench-row"
          title="ECHO's speech-aware floor: the share of the predicted tail kept where the sound is steady or rising (10 ships). Higher cuts more echo under speech, and more voice. Double-click to reset"
        >
          <span class="dn-bench-label">Echo floor</span>
          <input
            type="range" min="0" max="100" step="1" :value="roomFloor" :disabled="!engaged"
            @input="setRoomFloor(+$event.target.value)" @dblclick="setRoomFloor(D.roomFloor)"
          >
          <span class="dn-bench-value">{{ fmtPct(roomFloor) }}</span>
        </label>
        <label
          v-if="benchOpen" class="dn-bench-row"
          title="ECHO's speech-aware fall: how far a sound must drop below its recent peak (dB) before all of the tail counts (9 ships; it starts counting at 3). Lower cuts sooner after a word. Double-click to reset"
        >
          <span class="dn-bench-label">Echo fall</span>
          <input
            type="range" min="4" max="24" step="0.5" :value="roomFall" :disabled="!engaged"
            @input="setRoomFall(+$event.target.value)" @dblclick="setRoomFall(D.roomFall)"
          >
          <span class="dn-bench-value">{{ roomFall.toFixed(1) }}</span>
        </label>
        <label
          v-if="benchOpen" class="dn-bench-row"
          title="Where ECHO's predicted tail starts, in whole STFT hops (46 ms ships). Earlier reaches more of the early reflections, and predicts from frames that still hold the voice. Double-click to reset"
        >
          <span class="dn-bench-label">Echo start</span>
          <input
            type="range" min="1" max="8" step="1" :value="echoStartHops" :disabled="!engaged"
            @input="setEchoStart(Math.round($event.target.value * hopMs))" @dblclick="setEchoStart(D.echoStart)"
          >
          <span class="dn-bench-value">{{ echoStart }}</span>
        </label>
        <label
          v-if="benchOpen" class="dn-bench-row"
          title="Clicks: hold the open gain to a click's own few ms instead of the whole 46 ms frame, so the noise and room tail around a mouth click are cut like the pause they sit in. On ships"
        >
          <span class="dn-bench-label">Clicks</span>
          <input type="checkbox" :checked="transients" :disabled="!engaged" @change="setTransients($event.target.checked)">
          <span class="dn-bench-value">{{ transients ? 'ON' : 'OFF' }}</span>
        </label>
      </div>
      </template>
    </div>
  </FloatingWindow>
</template>

<style scoped>
.dn-body {
  /* Amber is the plugin's own colour (faders, OUT, NOISE REMAINING); warnings
     take one colour of their own, so the two never read as each other. The
     voice readout's caution is yellow, its warning red, as the VOICE strip. */
  --dn-warn: #ff8466;
  display: flex; flex-direction: column; gap: 16px; padding: 4px 8px;
  /* Both screens the same height, so Preview / Apply never jump when one
     gives way to the other (the reduction screen's height without the bench). */
  min-height: 378px;
}

/* Spectrum: legend and noise floor over the display. */
.dn-scope { display: flex; flex-direction: column; gap: 8px; }
.dn-spectrum-row { display: flex; align-items: flex-end; gap: 6px; }
/* THRESH, then NOISE / ECHO / REVERB, left of the plot. THRESH's well is
   a DEEP NAVY well (owner, December 2026: a neutral well read the same as the others; teal was too busy) ; its caption is the kit's, as the others' (owner, December 2026: coloured captions were tried and dropped) and set apart by a gap and a hairline. */
.dn-thresh-fader { padding-right: 8px; margin-right: 2px; border-right: 1px solid rgba(255, 255, 255, .07); }
.dn-thresh-fader :deep(.m-slot) {
  background: linear-gradient(180deg, #113054, #152962);
  box-shadow: inset 0 2px 8px rgba(0, 0, 0, .7), inset 0 0 0 1px rgba(120, 150, 235, .28), 0 1px 0 rgba(255, 255, 255, .04);
}
.dn-thresh-fader :deep(.m-mark-line) { background: rgba(150, 175, 240, .22); }
.dn-faders { flex: none; display: flex; gap: 6px; padding: 0 2px 0 2px; }

/* NOISE screen */
.dn-setup-head { display: flex; flex-direction: column; gap: 7px; padding: 4px 2px 0; }
.dn-setup-text { font: 500 12.5px/1.45 var(--m-font-ui); color: #aeb6bd; }
.dn-setup-foot { display: flex; justify-content: flex-end; }
.dn-spectrum { position: relative; }
/* The legend over the display's own column, aligned with its left edge: over
   the whole row it started above the faders and read as their captions. */
.dn-display { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.dn-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  font: 700 9.5px/1 var(--m-font-mono);
  letter-spacing: .14em;
  color: rgba(255, 255, 255, .72);
}
.dn-keys { margin-right: auto; display: flex; align-items: center; gap: 12px; }
.dn-keys > span { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.dn-keys > span.is-idle { opacity: .4; }
/* A layer's key is its on / off switch: off, it dims and its swatch empties. */
.dn-toggle {
  display: flex; align-items: center; gap: 6px; white-space: nowrap;
  padding: 3px 5px; margin: -3px -5px; border: 0; border-radius: 5px;
  background: none; color: inherit; font: inherit; letter-spacing: inherit; cursor: pointer;
}
.dn-toggle:hover { background: rgba(255, 255, 255, .06); }
.dn-toggle:focus-visible { outline: 1px solid rgba(255, 255, 255, .5); outline-offset: 0; }
.dn-toggle.is-idle { opacity: .55; }
.dn-toggle.is-off { opacity: .35; }
.dn-toggle.is-off .dn-key { filter: grayscale(1); }
.dn-keys.is-dense > .dn-toggle { gap: 5px; }
/* With REVERB's key (dev) six keys share the row: tighter, so VOICE LOST still fits. */
.dn-keys.is-dense { gap: 9px; letter-spacing: .07em; }
.dn-keys.is-dense > span { gap: 5px; }
.dn-key { display: inline-block; width: 14px; height: 2px; }
.dn-key.is-now { height: 2px; border-radius: 1px; background: #8c969d; }
.dn-key.is-in { width: 12px; height: 8px; border-radius: 2px; background: rgba(255, 255, 255, .16); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .4); }
.dn-key.is-removed { width: 12px; height: 8px; border-radius: 2px; background: repeating-linear-gradient(135deg, var(--m-accent) 0 1.2px, transparent 1.2px 3.5px); }
.dn-key.is-voice { width: 12px; height: 8px; border-radius: 2px; background: rgba(255, 95, 87, .55); box-shadow: inset 0 -1.5px 0 #ff5f57; }
.dn-key.is-thresh { width: 14px; height: 0; border-top: 2px solid #f2f4f5; }
.dn-key.is-removed-noise { width: 12px; height: 8px; border-radius: 2px; background: repeating-linear-gradient(135deg, rgba(255, 255, 255, .45) 0 1px, rgba(255, 255, 255, .08) 1px 4px); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .5); }
.dn-key.is-reverb { width: 12px; height: 8px; border-radius: 2px; background: rgba(94, 162, 255, .45); box-shadow: inset 0 1.5px 0 #5ea2ff; }
.dn-key.is-room { width: 12px; height: 8px; border-radius: 2px; background: rgba(169, 139, 255, .45); box-shadow: inset 0 1.5px 0 #a98bff; }
.dn-key.is-leak { width: 12px; height: 8px; border-radius: 2px; background: color-mix(in srgb, var(--m-accent) 60%, transparent); }

/* NOISE FROM card */
.dn-source {
  /* The waveform takes the screen's spare height (and a resize's extra). */
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: 16px;
  background: var(--m-panel);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .06), 0 0 0 1px rgba(0, 0, 0, .5);
}
.dn-strip { flex: 1; min-height: 140px; display: flex; flex-direction: column; }
.dn-strip > * { flex: 1; }
.dn-source-row { display: flex; align-items: center; gap: 12px; }
.dn-caption { flex: none; font: 600 10px/1 var(--m-font-ui); letter-spacing: .14em; color: #b8c0c7; }
.dn-spacer { flex: 1; }
.dn-tiles {
  flex: none;
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: linear-gradient(180deg, #15171a, #1d2024);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .8);
}
.dn-tile {
  height: 28px;
  box-sizing: border-box;
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  background: transparent;
}
.dn-tile.is-on {
  background: linear-gradient(180deg, #3c4149, #2a2e34);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .14), 0 6px 12px -6px rgba(0, 0, 0, .9), 0 0 0 1px rgba(0, 0, 0, .6);
}
.dn-tile:focus-visible { outline: 2px solid var(--m-accent); outline-offset: 1px; }
.dn-led { width: 6px; height: 6px; border-radius: 50%; background: #3a3d43; box-shadow: inset 0 1px 1px rgba(0, 0, 0, .7); }
.dn-tile.is-on .dn-led { background: var(--m-accent); box-shadow: 0 0 6px var(--m-accent); }
.dn-tile-label { font: 700 10px/1 var(--m-font-ui); letter-spacing: .14em; color: rgba(255, 255, 255, .6); }
.dn-tile.is-on .dn-tile-label { color: #eaf6f8; }
.dn-tile-hint { font: 500 9.5px/1 var(--m-font-mono); letter-spacing: .04em; color: rgba(255, 255, 255, .5); }
.dn-tile.is-on .dn-tile-hint { color: color-mix(in srgb, var(--m-accent) 60%, #ffffff); }

.dn-learn {
  display: flex;
  align-items: center;
  height: 30px;
  box-sizing: border-box;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  font: 700 12px/1 var(--m-font-ui);
  letter-spacing: .02em;
  color: #c9d0d6;
  background: rgba(255, 255, 255, .04);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .12);
}
.dn-learn.is-primary {
  color: #1b1408;
  background: linear-gradient(180deg, #f2ba62, #e8a33d);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .4), 0 0 0 1px rgba(0, 0, 0, .55), 0 6px 12px -6px rgba(0, 0, 0, .9);
}
.dn-learn:disabled { opacity: .45; cursor: default; }
/* A disabled primary reads as off, not as a dimmer amber (it read as half-on). */
.dn-learn.is-primary:disabled {
  opacity: 1; color: rgba(255, 255, 255, .38);
  background: rgba(255, 255, 255, .05); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .1);
}

.dn-status { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dn-status-led { width: 7px; height: 7px; flex: none; border-radius: 50%; background: #3a3d43; box-shadow: inset 0 1px 1px rgba(0, 0, 0, .7); }
.dn-status-led.is-on { background: var(--m-accent); box-shadow: 0 0 8px var(--m-accent); }
.dn-status-led.is-warn { background: var(--dn-warn); box-shadow: 0 0 8px var(--dn-warn); }
.dn-status-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 500 12px var(--m-font-ui);
  font-variant-numeric: tabular-nums;
  color: #c9d0d6;
}
.dn-status-text b { font-weight: 600; color: #eaf6f8; }
.dn-status.is-warn .dn-status-text b { color: var(--dn-warn); }

/* Bottom row of the REDUCE screen: three cards of one height — what the
   settings do (RESULT), the noise they work from with the way back to it
   (NOISE PROFILE), and the IN / OUT levels. They were three loose columns
   with a divider, a warning-coloured "← NOISE PROFILE" button and unlabelled
   figures (owner, December 2026). */
.dn-controls { display: grid; grid-template-columns: 208px minmax(0, 1fr) auto; gap: 10px; }
.dn-card {
  display: flex; flex-direction: column; gap: 9px; min-width: 0;
  padding: 10px 12px 11px; border-radius: 8px;
  /* Flat and set INTO the chassis (owner, December 2026): a darker fill, a
     tight dark outline and a faint lip below, where they were raised panels
     with a lighter gradient and a top highlight. */
  background: rgba(8, 11, 15, .32);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .55), 0 1px 0 rgba(255, 255, 255, .05);
}
.dn-card-head { display: flex; align-items: center; gap: 8px; height: 20px; }
.dn-rows { margin: 0; display: flex; flex-direction: column; gap: 3px; }
/* Fixed row height, so a colour change never moves the card. */
.dn-row {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px; height: 16px;
  font: 600 11.5px/16px var(--m-font-mono); letter-spacing: .03em; font-variant-numeric: tabular-nums;
  color: var(--m-ink-1, #eaf6f8);
}
.dn-row dt { font: 600 9.5px/16px var(--m-font-ui); letter-spacing: .12em; text-transform: uppercase; color: rgba(255, 255, 255, .5); }
.dn-row dd { margin: 0; white-space: nowrap; }
.dn-row.is-sub dd { font-weight: 500; font-size: 10.5px; color: rgba(255, 255, 255, .62); }
.dn-row.is-limited dd { color: #e8a33d; }
.dn-voice.is-ok dd { color: #7fd99a; }
.dn-voice.is-touch dd { color: #e8d45c; }
.dn-voice.is-warn dd { color: #ff6b5f; }
.dn-voice.is-busy dd, .dn-room.is-busy dd { opacity: .55; }
.dn-source-chip {
  padding: 3px 6px; border-radius: 5px; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  font: 700 9px/1 var(--m-font-ui); letter-spacing: .12em;
  color: color-mix(in srgb, var(--m-accent) 75%, #ffffff);
  background: color-mix(in srgb, var(--m-accent) 14%, transparent);
}
/* At the window's narrowest, SELECTION + CHANGE spilled past the card: a
   tighter head, and the chip (never the button) gives way if it is still short. */
.dn-profile .dn-card-head { gap: 6px; }
.dn-profile .dn-card-head .dn-caption { flex: none; }
/* Here the status line may take two lines rather than cut a warning short. */
.dn-profile .dn-status { align-items: flex-start; }
.dn-profile .dn-status-led { margin-top: 5px; }
.dn-profile .dn-status-text { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-height: 1.4; }
.dn-back {
  flex: none; height: 22px; padding: 0 9px; border: 0; border-radius: 6px; cursor: pointer; white-space: nowrap;
  font: 700 9.5px/1 var(--m-font-ui); letter-spacing: .1em;
  color: rgba(255, 255, 255, .72); background: rgba(255, 255, 255, .04);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .16);
}
.dn-back:hover { color: #fff; background: rgba(255, 255, 255, .08); }
.dn-back.is-warn { color: var(--dn-warn); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dn-warn) 50%, transparent); }
.dn-back:focus-visible { outline: 2px solid var(--m-accent); outline-offset: 1px; }
.dn-io { gap: 8px; }
.dn-bench-wrap { border-top: 1px dashed rgba(127, 127, 127, .3); padding-top: 8px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.dn-bench-toggle {
  border: 0; border-radius: 6px; padding: 4px 10px; cursor: pointer;
  background: linear-gradient(180deg, #34383e, #25282d);
  box-shadow: 0 2px 4px rgba(0, 0, 0, .55), inset 0 1px 0 rgba(255, 255, 255, .1), 0 0 0 1px rgba(0, 0, 0, .5);
  font: 600 10px/1 var(--m-font-mono); letter-spacing: .1em; color: #8a929a;
}
.dn-bench-toggle:hover { color: #c3c9cf; }
.dn-bench-row { align-self: stretch; display: flex; align-items: center; gap: 12px; padding: 0 8px; }
.dn-bench-label { flex: none; width: 110px; font: 600 10px/1 var(--m-font-ui); letter-spacing: .08em; color: #aeb6bd; }
.dn-bench-row input { flex: 1; accent-color: var(--m-accent); }
.dn-bench-value { flex: none; width: 30px; text-align: right; font: 600 11px/1 var(--m-font-mono); color: #eaf6f8; font-variant-numeric: tabular-nums; }
</style>
