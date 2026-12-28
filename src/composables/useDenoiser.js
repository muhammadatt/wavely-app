import { computed, ref, shallowRef, watch } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { applyToRegion } from './regionApply.js'
import { useWindows } from './useWindows.js'
import {
  registerChainPlugin, renderUpstream, upstreamDefs, upstreamSignature,
} from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import {
  applyDenoiserRegion, learnNoiseProfileRegion, NOISE_PROFILE_MAX_S, renderRegionToBuffer,
} from '../audio/processing.js'
import { voiceProfileSpans } from '../audio/analysisWindow.js'
import { readRegion, withSpansAudio } from '../audio/regionAudio.js'
import { getEffectChain } from '../audio/effectChain.js'
import { denoiserEffect as soloDenoiserEffect, DENOISER_DEFAULTS, toKernelParams as toDenoiserKernelParams } from '../audio/effects/denoiser.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'
import {
  DENOISE_DISPLAY_BANDS, binPowerToDb, displayBandMap, powerToBandsDb,
} from '../audio/dsp/spectralDenoise.js'
import { peakColumns, waveColumns } from '../audio/renderer.js'
import { noiseDropDb, cachedNoiseDropDb } from '../audio/denoiserNoiseDrop.js'
import { VOICE_LOSS_TOUCH_DB, VOICE_LOSS_WARN_DB } from '../audio/denoiserVoiceLoss.js'
import {
  PROFILE_GAP_WARN_DB, PROFILE_BAND_GAP_WARN_DB, PROFILE_EXCESS_WARN_DB, profileWarning, selectionCheck,
} from '../audio/dsp/spectralDenoise.js'

export { VOICE_LOSS_TOUCH_DB, VOICE_LOSS_WARN_DB }

/** The voice-loss sample: this much of the region, in this many spread blocks. */
const VOICE_SAMPLE_S = 10
const VOICE_SAMPLE_BLOCKS = 5
/** ROOM's decay is read off up to this much of the whole file, in this many spread blocks (dsp/roomDecay.js: ~0.4 s per 20 s). */
const DECAY_SAMPLE_S = 20
const DECAY_SAMPLE_BLOCKS = 5

/**
 * How far short of Reduction the measured drop may fall before the panel
 * says so. Reasoned: Threshold +3 falls 2–5 dB short up to Reduction 40 and
 * ~13 at 60; Threshold 0 ~10 at 40 and ~21 at 60 — those are the settings to
 * point at.
 */
export const DEPTH_LIMIT_HINT_DB = 8

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const DENOISER_WINDOW_ID = 'spectral-denoise'

export { PROFILE_GAP_WARN_DB }

export { PROFILE_BAND_GAP_WARN_DB, PROFILE_EXCESS_WARN_DB, profileWarning }

/** Columns of the panel's noise strip (the whole file, left to right). */
export const NOISE_STRIP_COLUMNS = 144

/**
 * Columns of the strip's WAVEFORM, finer than ADAPTIVE's track (which stays at
 * NOISE_STRIP_COLUMNS, placed by time), so the strip draws a continuous
 * waveform at the panel's full width.
 */
export const NOISE_STRIP_WAVE_COLUMNS = 1024

/**
 * Columns AUTO's learned frames are marked in, for the strip's amber spans:
 * finer than NOISE_STRIP_COLUMNS, whose columns grew seconds wide on a long
 * file and lit the speech round a short pause. Adjacent marks are joined by
 * the strip, so a pause still draws as one span.
 */
export const NOISE_STRIP_QUIET_COLUMNS = 4096

/** Where the noise comes from: the panel's NOISE FROM tiles. */
export const NOISE_SOURCES = ['selection', 'auto', 'adaptive']

/**
 * Spectral Denoise (prototype): a noise-profile MMSE-LSA denoiser that runs
 * entirely in the browser — no server call, no account.
 *
 * The profile is learned automatically from the whole file's quietest frames
 * the first time the plugin is turned on for a document ('auto'), or from the
 * selection when the user marks it as room tone ('selection'). It is kept per
 * document, so switching tabs does not denoise one file with another's noise.
 *
 * IN THE CHAIN, A SLOT LEARNS FROM WHAT REACHES IT, the way a DAW insert's
 * Learn hears whatever the plugins ahead of it produce: the learn spans are
 * rendered through the live slots ahead of it first (usePluginChain's
 * renderUpstream — the same renders the chain's Apply runs), then learned. The
 * profile is then FROZEN: preview and Apply both use it, so what is heard is
 * what is written. A signature of those upstream slots (order, ON / BYPASS,
 * settings) is stored with it; when it no longer matches, the status says the
 * profile is out of date and offers to learn again — nothing re-learns behind
 * the user's back, and Apply still uses the stored profile (a DAW renders with
 * the profile it holds). The solo copy has nothing ahead of it and learns from
 * the file.
 *
 * NOISE FROM: SELECTION (a stretch of room tone the user picks and Learns),
 * AUTO (the file's quietest steady noise, ≤ 2 s, learned on turn-on) — both LEARNED, each
 * kept per document, so switching between them never throws a profile away —
 * or ADAPTIVE — the kernel tracks the noise every
 * frame (NoiseTracker, MCRA-2), seeded from the profile when there is one, so
 * nothing has to be learned and nothing goes out of date: the mode for a slot
 * after a compressor or leveller, or noise that changes level. It costs a
 * little twinkle on steady noise, which is why LEARNED is the default.
 */
const copies = pluginCopies((copy, life) => {
  const effect = effectForCopy(soloDenoiserEffect, copy)
  const windowId = idForCopy(DENOISER_WINDOW_ID, copy)

  const reduction = ref(DENOISER_DEFAULTS.reduction)
  const threshold = ref(DENOISER_DEFAULTS.threshold)
  const smoothing = ref(DENOISER_DEFAULTS.smoothing)
  /** ROOM (0–100, 0 = off): late-reverb reduction (denoiserProcessor.js, REVERB). */
  const reverb = ref(DENOISER_DEFAULTS.reverb)
  /** BENCH only, never saved: ROOM's speech-aware weight — floor (%) and fall (dB). */
  const roomFloor = ref(DENOISER_DEFAULTS.roomFloor)
  const roomFall = ref(DENOISER_DEFAULTS.roomFall)
  const echoStart = ref(DENOISER_DEFAULTS.echoStart)
  /** BENCH only, never saved: hold the open gain to a click's burst (kernel TRANSIENTS). */
  const transients = ref(DENOISER_DEFAULTS.transients)
  /**
   * DISTANCE (0–100, 0 = off; shown as REVERB): online WPE dereverberation on the denoiser's own STFT,
   * before the noise gain — the Dereverb plugin inside this one. Saved with
   * the settings; the room it learns is not (it re-learns as it plays).
   */
  const distance = ref(DENOISER_DEFAULTS.distance)
  /**
   * The active file's room decay, measured (dsp/roomDecay.js): { decayS,
   * decays } or null — not measured yet, too few decays to say, or ROOM never
   * turned up. The kernel uses its own 0.4 s until it lands. Per file version,
   * never in a preset or a saved chain.
   */
  const roomDecay = shallowRef(null)
  /** docId → { revision, result } */
  const roomDecays = new Map()
  const noiseMode = ref(DENOISER_DEFAULTS.noiseMode)
  /** In LEARNED, which profile is used: 'auto' | 'selection'. */
  const learnFrom = ref('auto')
  /** dB the kernel takes off steady noise at the current settings (denoiserNoiseDrop.js); null until measured. */
  const noiseDrop = ref(null)
  /**
   * What the settings take off the VOICE (denoiserVoiceLoss.js), measured on
   * a sample of the selection (or the file) in a worker:
   * { totalDb, bandsDb } — the mean cut on voice cells, overall and per
   * display band (NaN where a band holds too little voice). null until there
   * is something to measure; `voiceLossBusy` while a newer one runs.
   */
  const voiceLoss = shallowRef(null)
  const voiceLossBusy = ref(false)
  /**
   * The drop the kernel reaches when it falls well short of Reduction (more
   * than DEPTH_LIMIT_HINT_DB): the panel then says Threshold is what limits
   * it. null when Reduction is (near enough) what happens.
   */
  const depthLimited = computed(() => {
    const d = noiseDrop.value
    return d != null && reduction.value - d > DEPTH_LIMIT_HINT_DB ? d : null
  })

  const engaged = ref(false)
  const delta = ref(false)
  const learning = ref(false)
  /** While learning through the slots ahead: 'LA Vintage 2A (1/2)' etc., else ''. */
  const learningStep = ref('')

  /** docId → { auto?: { profile, info }, selection?: { profile, info } } */
  const profiles = new Map()
  /** Bumped whenever `profiles` changes: the Map itself is not reactive. */
  const profilesVersion = ref(0)
  /** docId → Float32Array(NOISE_STRIP_COLUMNS): ADAPTIVE's tracked noise (dBFS) where played, NaN elsewhere. */
  const tracks = new Map()
  const trackColumns = shallowRef(null)
  let trackDuration = 0
  /** The active document's profile, or null. */
  const profile = shallowRef(null)
  // { source, noiseDb, speechDb, gapDb, worstGapDb, worstGapHz, excessDb, frames,
  //   seconds, start, end, duration, noiseColumns, sampleRate,
  //   upstream (signature at learn time), upstreamLabels }
  const profileInfo = ref(null)

  const inputLevels = ref([])
  const outputLevels = ref([])
  const reductionDb = ref(0)
  /** Live spectra on the display grid, dB (sine-equivalent per bin). */
  const inBandsDb = shallowRef(new Float32Array(DENOISE_DISPLAY_BANDS).fill(-120))
  const outBandsDb = shallowRef(new Float32Array(DENOISE_DISPLAY_BANDS).fill(-120))
  /** ADAPTIVE, while playing: the tracked noise level (dBFS) and, × Threshold, per band (dB). */
  const trackedNoiseDb = ref(null)
  const trackedBandsDb = shallowRef(null)
  let meterId = null
  let lastSeq = -1
  let following = false
  /** An AUTO learn was dropped or outlived its file: learn again once it settles. */
  let retryAutoLearn = false

  function useDenoiser() {
    const {
      state, appState, getAudioContext, hasSelection, showToast,
      peakCaches, peakCacheVersion, totalDuration, pinActiveDocument, getDocument,
    } = useEditorState()
    const { openWindow, closeWindow, isOpen } = useWindows()

    function currentParams() {
      return {
        profile: profile.value,
        reduction: reduction.value,
        threshold: threshold.value,
        smoothing: smoothing.value,
        noiseMode: noiseMode.value,
        reverb: reverb.value,
        reverbDecay: roomDecay.value?.decayS ?? null,
        roomFloor: roomFloor.value,
        roomFall: roomFall.value,
        echoStart: echoStart.value,
        distance: distance.value,
        transients: transients.value,
      }
    }

    /**
     * The noise the kernel decides against, on the display grid, dB, with
     * Threshold added: ADAPTIVE's live estimate while it plays, else the
     * learned profile (ADAPTIVE's seed).
     */
    const profileBandsDb = computed(() => {
      if (noiseMode.value === 'adaptive' && trackedBandsDb.value) return trackedBandsDb.value
      const p = profile.value
      const sr = profileInfo.value?.sampleRate
      if (!p || !sr) return null
      const out = new Float32Array(DENOISE_DISPLAY_BANDS)
      powerToBandsDb(p, displayBandMap(sr), out)
      for (let b = 0; b < out.length; b++) out[b] += threshold.value
      return out
    })

    /**
     * Where the profile stands, as structured state; the panel words it.
     * 'learning' | 'none' | 'stale' (the slots ahead changed since it was
     * learned) | 'weak' (little gap between noise and speech) | 'ok'
     */
    const profileStatus = computed(() => {
      if (learning.value) return { kind: 'learning', step: learningStep.value }
      if (noiseMode.value === 'adaptive') {
        return { kind: 'tracking', noiseDb: trackedNoiseDb.value, seeded: !!profile.value }
      }
      const info = profileInfo.value
      if (!info) return { kind: 'none' }
      if ((info.upstream ?? '') !== upstreamSignature(effect.id)) return { kind: 'stale', ...info }
      const why = profileWarning(info)
      if (why) return { kind: 'weak', why, ...info }
      return { kind: 'ok', ...info }
    })

    /** The NOISE FROM tile: 'selection' | 'auto' | 'adaptive'. */
    const noiseSource = computed(() => (noiseMode.value === 'adaptive' ? 'adaptive' : learnFrom.value))

    /**
     * The file's loudest |sample| per strip column. Its own computed, keyed on
     * the timeline and the peak caches only: the strip's other inputs (the
     * playhead, ADAPTIVE's track) change every frame while it plays, and a
     * whole-file peak scan per frame stuttered long files.
     */
    const stripPeaks = computed(() => {
      void peakCacheVersion.value
      const dur = totalDuration.value
      const file = state.currentFile
      if (!file || !(dur > 0)) return null
      return peakColumns(state.segments, peakCaches, file.sampleRate, dur, NOISE_STRIP_COLUMNS)
    })

    /** The strip's waveform: signed min / max per column (`waveColumns`), keyed as `stripPeaks`. */
    const stripWave = computed(() => {
      void peakCacheVersion.value
      const dur = totalDuration.value
      const file = state.currentFile
      if (!file || !(dur > 0)) return null
      return waveColumns(state.segments, peakCaches, file.sampleRate, dur, NOISE_STRIP_WAVE_COLUMNS)
    })

    /**
     * The noise strip under the display, for the panel to draw: the file's
     * loudest |sample| per column, and per mode where the noise was heard —
     * AUTO the share of each column the quietest frames cover, SELECTION the
     * learned span (and the selection, to learn from next), ADAPTIVE the
     * tracked noise level wherever it has played. A span learned before an
     * edit that changed the file's length is not drawn (it no longer lines up).
     * The playhead is NOT in it (`stripPlayhead`), so playback does not rebuild it.
     */
    const noiseStrip = computed(() => {
      void profilesVersion.value
      const peaks = stripPeaks.value
      if (!peaks) return null
      const dur = totalDuration.value
      const file = state.currentFile
      const entry = profiles.get(appState.activeDocumentId) ?? {}
      const lines = info => info && Math.abs(info.duration - dur) < 1e-6
      const auto = entry.auto?.info
      const sel = entry.selection?.info
      return {
        duration: dur,
        peaks,
        wave: stripWave.value,
        sampleRate: file.sampleRate,
        quiet: lines(auto) ? auto.noiseColumns ?? null : null,
        // AUTO found nothing steady, used the quietest frames instead, and
        // they read as more than noise (the 'unsteady' warning) — a clean
        // fallback is shown like any learned profile.
        quietFallback: lines(auto) ? profileWarning({ source: 'auto', ...auto }) === 'unsteady' : false,
        learnedSpan: lines(sel) ? { start: sel.start, end: sel.end } : null,
        selection: state.selection ? { start: state.selection.start, end: state.selection.end } : null,
        // Read unconditionally: behind the `===` the computed would not
        // subscribe to the track until the first one had already landed.
        track: trackColumnsFor(dur),
      }
    })

    function trackColumnsFor(dur) {
      const cols = trackColumns.value
      return trackDuration === dur ? cols : null
    }

    /**
     * SELECTION, before Learn: does the selected stretch look like room tone?
     * (`selectionCheck`: 'speech' when its loud parts reach the file's, 'long'
     * past a few seconds, else null.) Read from peak columns across the
     * selection against the strip's whole-file columns — no audio decoded, so
     * it updates as the selection moves. The panel warns; Learn still works.
     */
    const SELECTION_CHECK_COLUMNS = 64
    const selectionNoiseCheck = computed(() => {
      if (noiseSource.value !== 'selection') return null
      const sel = state.selection
      const file = state.currentFile
      const filePeaks = stripPeaks.value
      if (!sel || !file || !filePeaks || !(sel.end > sel.start)) return null
      const span = sel.end - sel.start
      const shifted = state.segments.map(seg => ({ ...seg, outputStart: seg.outputStart - sel.start }))
      const selPeaks = peakColumns(shifted, peakCaches, file.sampleRate, span, SELECTION_CHECK_COLUMNS)
      return selectionCheck(selPeaks, filePeaks, span)
    })

    /** Where the playhead is, for the ADAPTIVE strip's line and tag. */
    const stripPlayhead = computed(() => state.playhead)

    /** The entry the kernel uses: LEARNED the chosen source's; ADAPTIVE's seed, any learned one. */
    function activeEntry() {
      const entry = profiles.get(appState.activeDocumentId)
      if (!entry) return null
      if (noiseMode.value === 'adaptive') return entry[learnFrom.value] ?? entry.auto ?? entry.selection ?? null
      return entry[learnFrom.value] ?? null
    }

    function syncActiveProfile() {
      const entry = activeEntry()
      if (profile.value !== (entry?.profile ?? null) || profileInfo.value !== (entry?.info ?? null)) {
        profile.value = entry?.profile ?? null
        profileInfo.value = entry?.info ?? null
        pushParam('profile', profile.value)
      }
      const t = tracks.get(appState.activeDocumentId)
      trackColumns.value = t?.columns ?? null
      trackDuration = t?.duration ?? 0
    }

    /** ADAPTIVE, while playing: note the tracked noise at the playhead's column. */
    function recordTrack(noiseDb) {
      const dur = totalDuration.value
      if (!(dur > 0) || noiseDb == null || !Number.isFinite(noiseDb)) return
      const docId = appState.activeDocumentId
      let t = tracks.get(docId)
      if (!t || t.duration !== dur) {
        t = { duration: dur, columns: new Float32Array(NOISE_STRIP_COLUMNS).fill(NaN) }
        tracks.set(docId, t)
      }
      const c = Math.floor((state.playhead / dur) * NOISE_STRIP_COLUMNS)
      if (c < 0 || c >= NOISE_STRIP_COLUMNS) return
      if (t.columns[c] === noiseDb && trackColumns.value === t.columns) return
      // A new array each time, so the panel's computed sees the change.
      const next = Float32Array.from(t.columns)
      next[c] = noiseDb
      t.columns = next
      trackColumns.value = next
      trackDuration = dur
    }

    function initChain() {
      const chain = getEffectChain(getAudioContext())
      if (!chain.effects.find(e => e.id === effect.id)) chain.addEffect(effect)
      return chain
    }

    const nodesOf = chain => chain.effects.find(e => e.id === effect.id)?.nodes

    function startMeters(chain) {
      stopMeters()
      function tick() {
        const nodes = nodesOf(chain)
        if (nodes) {
          const chCount = state.currentFile?.channels ?? 1
          inputLevels.value = snapshotLevels(nodes.getInputLevels(chCount))
          outputLevels.value = snapshotLevels(nodes.getOutputLevels(chCount))
          const m = nodes.getMeter()
          if (m.seq !== lastSeq) {
            lastSeq = m.seq
            reductionDb.value = m.reductionDb
            const a = new Float32Array(DENOISE_DISPLAY_BANDS)
            const b = new Float32Array(DENOISE_DISPLAY_BANDS)
            for (let i = 0; i < a.length; i++) {
              a[i] = binPowerToDb(m.inBands[i])
              b[i] = binPowerToDb(m.outBands[i])
            }
            inBandsDb.value = a
            outBandsDb.value = b
            trackedNoiseDb.value = m.noiseDb
            if (noiseMode.value === 'adaptive' && state.isPlaying) recordTrack(m.noiseDb)
            if (m.noiseBands) {
              const c = new Float32Array(DENOISE_DISPLAY_BANDS)
              for (let i = 0; i < c.length; i++) c[i] = binPowerToDb(m.noiseBands[i])
              trackedBandsDb.value = c
            } else trackedBandsDb.value = null
          }
        }
        meterId = requestAnimationFrame(tick)
      }
      meterId = requestAnimationFrame(tick)
    }

    function stopMeters() {
      if (meterId !== null) {
        cancelAnimationFrame(meterId)
        meterId = null
      }
      inputLevels.value = []
      outputLevels.value = []
      reductionDb.value = 0
      trackedNoiseDb.value = null
      trackedBandsDb.value = null
    }

    function pushParam(name, value) {
      if (!engaged.value) return
      getEffectChain(getAudioContext()).updateParam(effect.id, name, value)
    }

    function pushAllParams(chain) {
      for (const [name, value] of Object.entries(currentParams())) chain.updateParam(effect.id, name, value)
    }

    function toggleEngaged() {
      const chain = initChain()
      engaged.value = !engaged.value
      chain.setEnabled(effect.id, engaged.value)
      if (engaged.value) {
        syncActiveProfile()
        pushAllParams(chain)
        startMeters(chain)
        // First time on for this file: learn from the whole file's pauses.
        // A tick later: the chain switches a new slot ON before it puts it in
        // the rack (usePluginChain's addDef), and learning now would hear none
        // of the slots ahead of it.
        // ADAPTIVE needs no profile: it tracks from the first frame.
        setTimeout(() => {
          if (engaged.value && wantsAutoLearn()) learn('auto')
        }, 0)
      } else {
        if (delta.value) toggleDelta()
        stopMeters()
      }
    }

    function toggleDelta() {
      delta.value = !delta.value
      const nodes = engaged.value ? nodesOf(getEffectChain(getAudioContext())) : null
      nodes?.setDelta(delta.value)
      if (!engaged.value) delta.value = false
    }

    function setReduction(v) { reduction.value = v; pushParam('reduction', v) }
    function setThreshold(v) { threshold.value = v; pushParam('threshold', v) }
    function setSmoothing(v) { smoothing.value = v; pushParam('smoothing', v) }
    function setReverb(v) { reverb.value = v; pushParam('reverb', v) }
    function setRoomFloor(v) { roomFloor.value = v; pushParam('roomFloor', v) }
    function setRoomFall(v) { roomFall.value = v; pushParam('roomFall', v) }
    function setEchoStart(v) { echoStart.value = v; pushParam('echoStart', v) }
    function setDistance(v) { distance.value = v; pushParam('distance', v) }
    function setTransients(v) { transients.value = !!v; pushParam('transients', !!v) }

    /** The active file's measured decay, if this file version has one. */
    function syncRoomDecay() {
      const docId = appState.activeDocumentId
      const e = roomDecays.get(docId)
      const next = e && e.revision === getDocument(docId)?.revision && e.upstream === upstreamSignature(effect.id)
        ? e.result : null
      if (next === roomDecay.value) return
      roomDecay.value = next
      pushParam('reverbDecay', next?.decayS ?? null)
    }

    /** AUTO with nothing learned for this file yet: learn it (never SELECTION — that waits for the user). */
    function wantsAutoLearn() {
      return noiseMode.value === 'learned' && learnFrom.value === 'auto' && !profile.value && !learning.value
    }

    /** LEARNED ↔ ADAPTIVE. Into AUTO with nothing learned for this file, learn. */
    function setNoiseMode(v) {
      const mode = v === 'adaptive' ? 'adaptive' : 'learned'
      if (noiseMode.value === mode) return
      noiseMode.value = mode
      trackedNoiseDb.value = null
      trackedBandsDb.value = null
      syncActiveProfile()
      pushParam('noiseMode', mode)
      if (engaged.value && wantsAutoLearn()) learn('auto')
    }

    /** Which learned profile LEARNED uses, without leaving ADAPTIVE. */
    function setLearnFrom(v) {
      const from = v === 'selection' ? 'selection' : 'auto'
      if (learnFrom.value === from) return
      learnFrom.value = from
      syncActiveProfile()
      if (engaged.value && wantsAutoLearn()) learn('auto')
    }

    /** The NOISE FROM tiles: SELECTION / AUTO (LEARNED) or ADAPTIVE. */
    function setNoiseSource(v) {
      if (v === 'adaptive') { setNoiseMode('adaptive'); return }
      // Source first, so leaving ADAPTIVE lands on the chosen profile.
      learnFrom.value = v === 'selection' ? 'selection' : 'auto'
      if (noiseMode.value === 'adaptive') setNoiseMode('learned')
      syncActiveProfile()
      if (engaged.value && wantsAutoLearn()) learn('auto')
    }

    /**
     * Learn the noise profile. 'auto': the whole file's quietest frames.
     * 'selection': every frame of the selection (or of `span`), which the user
     * says is room tone.
     */
    async function learn(source = 'auto', span = null) {
      if (!state.currentFile || learning.value) return
      // Pinned: through the slots ahead, every render reads the ACTIVE file's
      // settings, rate and channels, so any switch while it runs (A → B → A
      // included) makes the result a mixture; and an edit makes it describe a
      // timeline that is gone. Either way it is dropped, never stored.
      const pin = pinActiveDocument('Noise learning')
      const docId = pin.docId
      const revision = getDocument(docId)?.revision
      const { sampleRate, channels } = state.currentFile
      // The file's length NOW: read after the render it could be another
      // file's (a tab switch) or an edited one, and the strip would then hide
      // or misplace what was learned.
      const duration = totalDuration.value || state.currentFile.duration
      let start = 0
      let end = duration
      if (source === 'selection') {
        // `span`: learn a stretch again (Relearn), else the selection.
        const sel = span ?? state.selection
        if (!sel) {
          showToast('Select a second or two with no speech in it first')
          return
        }
        start = Math.max(0, sel.start)
        end = Math.min(duration, sel.end)
        if (!(end > start)) {
          showToast('That stretch is no longer in the file — select room tone and learn again')
          return
        }
      }
      // What reaches this slot, read BEFORE the render: a knob turned upstream
      // while it runs then shows the profile as out of date, as it is.
      const upstream = upstreamSignature(effect.id)
      const upstreamLabels = upstreamDefs(effect.id).map(d => d.label)
      const segments = state.segments
      learning.value = true
      learningStep.value = ''
      try {
        const result = await learnNoiseProfileRegion(
          segments, start, end, sampleRate, channels,
          {
            mode: source === 'selection' ? 'all' : 'auto',
            // The quietest frames' places, drawn on the strip (the whole file).
            columns: source === 'auto' ? NOISE_STRIP_QUIET_COLUMNS : 0,
            renderSpan: upstreamLabels.length === 0 ? null : (a, b, i, n) => {
              pin.check()
              return renderUpstream(
                effect.id, segments, a, b,
                segs => renderRegionToBuffer(segs, a, b, sampleRate, channels),
                (k, m, label) => { learningStep.value = n > 1 ? `${label} · ${i + 1}/${n}` : label },
              )
            },
          },
        )
        if (!result.ok) {
          showToast(result.reason === 'too-short'
            ? 'Too little audio to learn the noise — select at least half a second'
            : 'Nothing but silence there to learn from')
          return
        }
        const info = {
          source,
          noiseDb: result.noiseDb,
          speechDb: result.speechDb,
          gapDb: result.gapDb,
          worstGapDb: result.worstGapDb,
          worstGapHz: result.worstGapHz,
          excessDb: result.excessDb,
          fallback: !!result.fallback,
          frames: result.frames,
          seconds: Math.min(end - start, NOISE_PROFILE_MAX_S),
          start,
          end,
          duration,
          noiseColumns: result.noiseColumns ?? null,
          sampleRate,
          upstream,
          upstreamLabels,
        }
        // Learned from the file alone, the captured segments are this file's
        // whatever is active now, so only an edit drops it; through the slots
        // ahead, any switch since the pin does too.
        if (upstreamLabels.length > 0) pin.check()
        else if (getDocument(docId)?.revision !== revision) throw new DocumentSwitchedError('Noise learning')
        profiles.set(docId, { ...profiles.get(docId), [source]: { profile: result.profile, info } })
        profilesVersion.value++
        // The user may have switched tabs while it ran: only show it if it is theirs.
        if (appState.activeDocumentId === docId) {
          // A Learn from the selection is a choice: it makes SELECTION the
          // source (ADAPTIVE keeps its mode, seeded from what was learned). An
          // auto learn chooses nothing — the user may have moved on meanwhile.
          if (source === 'selection') learnFrom.value = 'selection'
          syncActiveProfile()
        }
      } catch (err) {
        if (err instanceof DocumentSwitchedError) {
          // AUTO learns again for whatever is active once this settles; a
          // selection is the user's to choose again.
          if (source === 'auto') retryAutoLearn = true
          else showToast('Learning was dropped: the file changed while it ran — learn again')
        } else {
          console.error('Noise profile learning failed:', err)
          showToast('Could not learn the noise profile')
        }
      } finally {
        learning.value = false
        learningStep.value = ''
      }
    }

    function renderRegion(segments, start, end) {
      return applyDenoiserRegion(
        segments, start, end, currentParams(),
        state.currentFile.sampleRate, state.currentFile.channels,
      )
    }

    async function apply() {
      if (!state.selection) return false
      // The file and the selection the user pressed Apply on, taken BEFORE a
      // learn that may run first: a switch while it learns must not land the
      // apply on another file (one that has a profile would pass every check).
      const { start, end } = state.selection
      if (noiseMode.value === 'learned' && !profile.value) {
        if (learnFrom.value !== 'auto') {
          showToast('Select a stretch with no speech and press Learn first')
          return false
        }
        const pin = pinActiveDocument('SoftRoom Denoiser')
        await learn('auto')
        try {
          pin.check()
        } catch (err) {
          showToast(err.message)
          return false
        }
        if (!profile.value) return false
      }
      const wasEngaged = engaged.value
      if (wasEngaged) toggleEngaged()
      // The shared render-and-commit (pin, processing overlay, peak cache,
      // refusal on a tab switch): CLAUDE.md, "Pin every apply to its document".
      const out = await applyToRegion({
        what: 'SoftRoom Denoiser',
        label: 'spectral denoise',
        busy: 'Removing noise...',
        start,
        end,
        render: async ({ segments, start: a, end: b, sampleRate, channels }) => ({
          buffer: await applyDenoiserRegion(segments, a, b, currentParams(), sampleRate, channels),
        }),
      })
      if (out) {
        showToast('Noise reduced')
        return true
      }
      if (wasEngaged && !engaged.value) toggleEngaged()
      return false
    }

    function teardown() {
      stopMeters()
    }

    // A tab switch brings that file's own profile (or none — learned on the
    // next turn-on). Installed once per copy, in the copy's own scope.
    if (!following) {
      following = true
      life.scope.run(() => {
        watch(() => appState.activeDocumentId, () => {
          syncActiveProfile()
          // That file's own room decay, or the kernel's default until it is measured.
          syncRoomDecay()
          // The live kernel starts its estimate over: ADAPTIVE must not filter
          // this file with the last one's tracked noise (syncActiveProfile has
          // already sent this file's seed, or none — messages arrive in order).
          if (engaged.value) nodesOf(getEffectChain(getAudioContext()))?.resetTracking()
          if (learning.value) retryAutoLearn = true
          else if (engaged.value && wantsAutoLearn()) learn('auto')
        })
        // A learn that was dropped, or ran on while the user moved to a file
        // with nothing learned: learn for the active file once it settles. In
        // the copy's scope, so disposing the copy cancels it.
        watch(learning, (busy) => {
          if (busy || !retryAutoLearn) return
          retryAutoLearn = false
          if (engaged.value && wantsAutoLearn()) learn('auto')
        })
      })
      life.onDispose(() => { profiles.clear(); tracks.clear(); roomDecays.clear() })

      // What the kernel takes off steady noise at these settings (the NOISE
      // FLOOR readout's "after"). ~25 ms a setting, so a drag waits until it
      // rests; a setting already measured answers at once.
      life.scope.run(() => {
        let timer = null
        watch([reduction, threshold, smoothing, reverb, roomDecay, roomFloor, roomFall, echoStart], () => {
          const p = {
            reductionDb: reduction.value, thresholdDb: threshold.value, smoothing: smoothing.value,
            reverbAmount: reverb.value, reverbDecayS: roomDecay.value?.decayS,
            reverbWeightMin: roomFloor.value / 100, reverbWeightHiDb: roomFall.value,
            reverbLateS: toDenoiserKernelParams({ echoStart: echoStart.value }).reverbLateS,
          }
          const hit = cachedNoiseDropDb(p)
          clearTimeout(timer)
          if (hit !== undefined) { noiseDrop.value = hit; return }
          timer = setTimeout(() => { noiseDrop.value = noiseDropDb(p) }, noiseDrop.value == null ? 0 : 150)
        }, { immediate: true })
        life.onDispose(() => clearTimeout(timer))
      })

      // What the settings take off the voice: the other half of the trade-off.
      life.scope.run(() => {
        let worker = null
        let sampleKey = ''
        let seq = 0
        let timer = null
        // ROOM's decay: one measurement per file version, on the same worker.
        let decaySeq = 0
        let decayKey = ''
        // A measurement held back for the decay in flight: measured with the
        // 0.4 s stand-in, it ran twice per file version (once more on landing).
        let measureAfterDecay = false
        const region = () => {
          const sel = state.selection
          const dur = totalDuration.value || state.currentFile?.duration || 0
          return sel ? { start: Math.max(0, sel.start), end: Math.min(dur, sel.end) } : { start: 0, end: dur }
        }
        function ensureWorker() {
          if (worker) return worker
          worker = new Worker(new URL('../workers/voiceLossWorker.js', import.meta.url), { type: 'module' })
          worker.onmessage = (e) => {
            if (e.data.type === 'decay') {
              // Stored under the file it was MEASURED on, carried through the
              // worker: the active file may have changed while it ran.
              const { docId, revision, upstream, result } = e.data
              const had = roomDecays.get(docId)
              if (had && had.revision > revision) return
              roomDecays.set(docId, { revision, upstream, result })
              syncRoomDecay()
              // The held-back measurement, now with the decay. When it changed
              // roomDecay the watcher asks too, and the shared timer keeps one.
              if (measureAfterDecay) {
                measureAfterDecay = false
                clearTimeout(timer)
                timer = setTimeout(measure, 0)
              }
              return
            }
            if (e.data.seq !== seq) return
            voiceLossBusy.value = false
            if (e.data.type === 'done') voiceLoss.value = e.data.result
            else console.error('Voice-loss measurement failed:', e.data.message)
          }
          return worker
        }
        /**
         * The decay (ECHO off included: the display shows the echo available)
         * of what REACHES this slot if this file version (and the slots ahead)
         * has none yet — rendered through the live slots ahead like the
         * profile and the voice-loss sample, or a compressor ahead would leave
         * ROOM predicting the raw file's tail. True when a measurement was
         * sent: the worker answers in order, and the measure that wanted it
         * waits for it.
         */
        async function measureDecay(w, my) {
          const file = state.currentFile
          const docId = appState.activeDocumentId
          const revision = getDocument(docId)?.revision
          const upstream = upstreamSignature(effect.id)
          const key = `${docId}|${revision}|${upstream}`
          // Measured at ECHO 0 too: the display shows the echo available to cut
          // before the fader moves.
          if (!file || key === decayKey) return false
          const e = roomDecays.get(docId)
          if (e && e.revision === revision && e.upstream === upstream) { decayKey = key; syncRoomDecay(); return false }
          const dur = totalDuration.value || file.duration || 0
          if (!(dur > 0)) return false
          const spans = voiceProfileSpans(0, dur, DECAY_SAMPLE_S, DECAY_SAMPLE_BLOCKS)
          const segments = state.segments
          const { sampleRate, channels } = file
          const parts = []
          for (const sp of spans) {
            if (upstreamDefs(effect.id).length > 0) {
              let part
              try {
                part = await renderUpstream(effect.id, segments, sp.start, sp.end,
                  segs => renderRegionToBuffer(segs, sp.start, sp.end, sampleRate, channels))
              } catch (err) {
                if (my === seq) console.error('Room decay sample through the chain failed:', err)
                return false
              }
              if (my !== seq) return false
              parts.push(part)
            } else {
              parts.push(await readRegion(segments, sp.start, sp.end, sampleRate, channels))
            }
          }
          const mono = monoOf(parts)
          decayKey = key
          w.postMessage({ type: 'decay', seq: ++decaySeq, docId, revision, upstream, samples: mono, sampleRate }, [mono.buffer])
          return true
        }
        /** Mono mix of `parts` (channel arrays), end to end. */
        function monoOf(parts) {
          const n = parts.reduce((a, pt) => a + (pt[0]?.length ?? 0), 0)
          const mono = new Float32Array(n)
          let at = 0
          for (const pt of parts) {
            const len = pt[0]?.length ?? 0
            for (const ch of pt) for (let i = 0; i < len; i++) mono[at + i] += ch[i] / pt.length
            at += len
          }
          return mono
        }
        async function measure() {
          const file = state.currentFile
          // VOICE is the noise gain's alone: DISTANCE's filter learns the room
          // over seconds, and the sample's short blocks would show it barely
          // started (WPE takes ~0.6 dB off the speech, measured on the echo clip).
          const p = { ...currentParams(), distance: 0 }
          // While on, or while its window is open even with it off: the panel's
          // RESULT is a prediction from the settings, and showed the noise half
          // of it with the plugin off while the voice half read "—".
          if (!(engaged.value || isOpen(windowId)) || !file || (p.noiseMode !== 'adaptive' && !p.profile)) {
            seq++
            voiceLoss.value = null
            voiceLossBusy.value = false
            return
          }
          const { start, end } = region()
          if (!(end > start)) {
            seq++
            voiceLoss.value = null
            voiceLossBusy.value = false
            return
          }
          const docId = appState.activeDocumentId
          // In a chain slot the sample is what REACHES the slot (the live slots
          // ahead rendered over it), as the profile was learned: measured on the
          // raw file, a slot ahead that moves the level put the voice and the
          // profile at different levels and the figure read nothing like it.
          const upstream = upstreamSignature(effect.id)
          const key = `${docId}|${getDocument(docId)?.revision}|${start}|${end}|${upstream}`
          const w = ensureWorker()
          const my = ++seq
          voiceLossBusy.value = true
          if (key !== sampleKey) {
            const spans = voiceProfileSpans(start, end, VOICE_SAMPLE_S, VOICE_SAMPLE_BLOCKS)
            const segments = state.segments
            const { sampleRate, channels } = file
            let parts
            if (upstreamDefs(effect.id).length === 0) {
              try {
                // At once when the audio is in memory; a wait when it is on disk.
                parts = await withSpansAudio(segments, spans.map(sp => [sp.start, sp.end]),
                  () => spans.map(sp => renderRegionToBuffer(segments, sp.start, sp.end, sampleRate, channels)))
              } catch (err) {
                if (my !== seq) return
                console.error('Voice-loss sample could not be read:', err)
                voiceLoss.value = null
                voiceLossBusy.value = false
                return
              }
              if (my !== seq) return
            } else {
              parts = []
              try {
                for (const sp of spans) {
                  const part = await renderUpstream(
                    effect.id, segments, sp.start, sp.end,
                    segs => renderRegionToBuffer(segs, sp.start, sp.end, sampleRate, channels),
                  )
                  // Superseded (a setting, the region, the file or a slot ahead
                  // moved): the newer call renders its own.
                  if (my !== seq) return
                  parts.push(part)
                }
              } catch (err) {
                if (my !== seq) return
                console.error('Voice-loss sample through the chain failed:', err)
                voiceLoss.value = null
                voiceLossBusy.value = false
                return
              }
              if (my !== seq) return
            }
            const mono = monoOf(parts)
            w.postMessage({ type: 'sample', samples: mono, sampleRate }, [mono.buffer])
            sampleKey = key
          }
          // A decay just sent: measure once it lands (the worker answers in
          // order), not now with the stand-in and again after.
          if (await measureDecay(w, my)) { if (my === seq) measureAfterDecay = true; return }
          if (my !== seq) return
          // REVERB's band on the display: the filter is run alongside, tally
          // only, and the panel scales it by the fader (~1.8× the measurement).
          const params = { ...toDenoiserKernelParams({ ...DENOISER_DEFAULTS, ...p }), distanceTally: true }
          w.postMessage({ type: 'measure', seq: my, params })
        }
        watch(
          [reduction, threshold, smoothing, reverb, roomDecay, roomFloor, roomFall, echoStart, noiseMode, profile, engaged, () => isOpen(windowId),
            () => state.selection?.start, () => state.selection?.end,
            () => appState.activeDocumentId, () => getDocument(appState.activeDocumentId)?.revision,
            () => upstreamSignature(effect.id)],
          () => {
            clearTimeout(timer)
            timer = setTimeout(measure, voiceLoss.value == null ? 0 : 150)
          },
          { immediate: true },
        )
        life.onDispose(() => { clearTimeout(timer); worker?.terminate(); worker = null })
      })
    }

    registerChainPlugin({
      id: effect.id,
      windowId,
      label: 'SoftRoom Denoiser',
      dispose: life.dispose,
      isActive: () => engaged.value,
      setActive: (on) => { if (engaged.value !== on) toggleEngaged() },
      render: renderRegion,
      resume: () => { syncActiveProfile(); startMeters(initChain()) },
      suspend: teardown,
      // The chain's Apply renders with the stored profile; it cannot learn one
      // mid-render, since learning hears the slots ahead, which are rendering.
      // ADAPTIVE needs neither, and is never out of date.
      unavailable: () => (learning.value ? 'still learning the noise'
        : noiseMode.value === 'adaptive' || profile.value ? ''
          : learnFrom.value === 'selection' ? 'learn the noise from a selection first' : 'learn the noise first'),
    })

    return {
      reduction, threshold, smoothing, reverb, distance, roomDecay, roomFloor, roomFall, echoStart, transients, noiseMode, learnFrom, noiseSource, noiseStrip, stripPlayhead, selectionNoiseCheck,
      engaged, delta, learning, learningStep,
      profile, profileInfo, profileStatus, profileBandsDb,
      inputLevels, outputLevels, reductionDb, inBandsDb, outBandsDb, noiseDrop, depthLimited,
      voiceLoss, voiceLossBusy,
      hasSelection,
      toggleEngaged, toggleDelta, setReduction, setThreshold, setSmoothing, setReverb, setRoomFloor, setRoomFall, setEchoStart, setDistance, setTransients, setNoiseMode,
      setLearnFrom, setNoiseSource,
      learn, apply, teardown,
      openModal: () => openWindow(windowId),
      closeModal: () => closeWindow(windowId),
    }
  }

  return useDenoiser
})

/** The copy the calling window edits (the solo copy outside a plugin window), or `copy` when named. */
export function useDenoiser(copy) {
  return copies(copy)()
}

/** The copies of this plugin built so far, without building any (see perFilePluginSettings.js). */
useDenoiser.builtCopies = () => copies.built()
