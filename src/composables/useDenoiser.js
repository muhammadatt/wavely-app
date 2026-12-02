import { computed, ref, shallowRef, watch } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { useWindows } from './useWindows.js'
import {
  registerChainPlugin, renderUpstream, upstreamDefs, upstreamSignature,
} from './usePluginChain.js'
import { pluginCopies, effectForCopy, idForCopy } from './pluginCopies.js'
import {
  applyDenoiserRegion, learnNoiseProfileRegion, computePeakCache, NOISE_PROFILE_MAX_S,
} from '../audio/processing.js'
import { getEffectChain } from '../audio/effectChain.js'
import { denoiserEffect as soloDenoiserEffect, DENOISER_DEFAULTS } from '../audio/effects/denoiser.js'
import { snapshotLevels } from '../audio/effects/levelTap.js'
import {
  DENOISE_DISPLAY_BANDS, binPowerToDb, displayBandMap, powerToBandsDb,
} from '../audio/dsp/spectralDenoise.js'
import { peakColumns } from '../audio/renderer.js'

// Registry id of this plugin's window. Must match the entry in src/ui/registry.js.
export const DENOISER_WINDOW_ID = 'spectral-denoise'

/**
 * Under this gap between the speech level and the learned noise, the "pauses"
 * the auto profile found probably held voice too — say so rather than let the
 * user wonder why the voice got thinner. Reasoned, not measured.
 */
export const PROFILE_GAP_WARN_DB = 12

/**
 * AUTO: under this gap between the speech's level and the profile in any
 * speech band (250 Hz–4 kHz, learnNoiseProfile's `worstGapDb`), the noise sits
 * close enough to the voice there that reducing it costs voice. Reasoned, like
 * the overall check; clean test files read 21–24 dB.
 */
export const PROFILE_BAND_GAP_WARN_DB = 12

/**
 * Over this, the frames the profile came from were not steady noise: their
 * mean sits this far above their median (`excessDb`) — speech, or a noise that
 * changes level, got in. Measured on the marketing samples (December 2026):
 * clean −0.0 to 0.3 dB; the same files with their pauses cut out 6.9–12 dB;
 * the AC switching on mid-take 6.4.
 */
export const PROFILE_EXCESS_WARN_DB = 4

/**
 * Why a learned profile is suspect, or null. `info` is the stored profile's.
 * 'mixed': the frames held more than steady noise (both sources). 'close' /
 * 'gap': the noise is near the voice in a band / overall — AUTO only: a
 * selection is room tone by the user's word, and its own frames are no measure
 * of the speech.
 */
export function profileWarning(info) {
  if (!info) return null
  if (info.excessDb > PROFILE_EXCESS_WARN_DB) return 'mixed'
  if (info.source !== 'auto') return null
  if (info.worstGapDb < PROFILE_BAND_GAP_WARN_DB) return 'close'
  if (info.gapDb < PROFILE_GAP_WARN_DB) return 'gap'
  return null
}

/** Columns of the panel's noise strip (the whole file, left to right). */
export const NOISE_STRIP_COLUMNS = 144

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
 * AUTO (the file's quietest tenth, learned on turn-on) — both LEARNED, each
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
  const noiseMode = ref(DENOISER_DEFAULTS.noiseMode)
  /** In LEARNED, which profile is used: 'auto' | 'selection'. */
  const learnFrom = ref('auto')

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
  // { source, noiseDb, speechDb, gapDb, frames, seconds, sampleRate,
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

  function useDenoiser() {
    const {
      state, appState, getAudioContext, hasSelection, replaceRegion, setPeakCache,
      startProcessing, endProcessing, pinActiveDocument, showToast,
      peakCaches, peakCacheVersion, totalDuration,
    } = useEditorState()
    const { openWindow, closeWindow } = useWindows()

    function currentParams() {
      return {
        profile: profile.value,
        reduction: reduction.value,
        threshold: threshold.value,
        smoothing: smoothing.value,
        noiseMode: noiseMode.value,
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
     * The noise strip under the display, for the panel to draw: the file's
     * loudest |sample| per column, and per mode where the noise was heard —
     * AUTO the share of each column the quietest frames cover, SELECTION the
     * learned span (and the selection, to learn from next), ADAPTIVE the
     * tracked noise level wherever it has played. A span learned before an
     * edit that changed the file's length is not drawn (it no longer lines up).
     */
    const noiseStrip = computed(() => {
      void peakCacheVersion.value
      void profilesVersion.value
      const dur = totalDuration.value
      const file = state.currentFile
      if (!file || !(dur > 0)) return null
      const peaks = peakColumns(state.segments, peakCaches, file.sampleRate, dur, NOISE_STRIP_COLUMNS)
      const entry = profiles.get(appState.activeDocumentId) ?? {}
      const lines = info => info && Math.abs(info.duration - dur) < 1e-6
      const auto = entry.auto?.info
      const sel = entry.selection?.info
      return {
        duration: dur,
        peaks,
        sampleRate: file.sampleRate,
        quiet: lines(auto) ? auto.noiseColumns ?? null : null,
        // The learned noise levels (frame RMS, dBFS), drawn as a band.
        autoNoiseDb: auto ? auto.noiseDb : null,
        learnedSpan: lines(sel) ? { start: sel.start, end: sel.end } : null,
        selectionNoiseDb: sel ? sel.noiseDb : null,
        selection: state.selection ? { start: state.selection.start, end: state.selection.end } : null,
        track: trackDuration === dur ? trackColumns.value : null,
        playhead: state.playhead,
      }
    })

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
      const docId = appState.activeDocumentId
      const { sampleRate, channels } = state.currentFile
      let start = 0
      let end = totalDuration.value || state.currentFile.duration
      if (source === 'selection') {
        // `span`: learn a stretch again (Relearn), else the selection.
        const sel = span ?? state.selection
        if (!sel) return
        ;({ start, end } = sel)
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
            columns: source === 'auto' ? NOISE_STRIP_COLUMNS : 0,
            renderSpan: upstreamLabels.length === 0 ? null : (a, b, i, n) => renderUpstream(
              effect.id, segments, a, b,
              (k, m, label) => { learningStep.value = n > 1 ? `${label} · ${i + 1}/${n}` : label },
            ),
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
          frames: result.frames,
          seconds: Math.min(end - start, NOISE_PROFILE_MAX_S),
          start,
          end,
          duration: totalDuration.value,
          noiseColumns: result.noiseColumns ?? null,
          sampleRate,
          upstream,
          upstreamLabels,
        }
        // Learned through the slots ahead, the renders read the ACTIVE file's
        // rate and channels as they ran: a switch away mid-learn makes the
        // result a mixture, so it is dropped (the next turn-on learns again).
        if (upstreamLabels.length > 0 && appState.activeDocumentId !== docId) return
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
        console.error('Noise profile learning failed:', err)
        showToast('Could not learn the noise profile')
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
      if (noiseMode.value === 'learned' && !profile.value) {
        if (learnFrom.value !== 'auto') {
          showToast('Select a stretch with no speech and press Learn first')
          return false
        }
        await learn('auto')
        if (!profile.value) return false
      }
      const { start, end } = state.selection
      const pin = pinActiveDocument('Spectral Denoise')
      const wasEngaged = engaged.value
      if (wasEngaged) toggleEngaged()

      startProcessing('Removing noise...', pin.docId)
      try {
        const buffer = await renderRegion(state.segments, start, end)
        pin.check()
        const bufferId = replaceRegion(start, end, buffer, 'spectral denoise', pin.docId, pin.selection)
        setPeakCache(bufferId, await computePeakCache(buffer, 256))
        showToast('Noise reduced')
        return true
      } catch (err) {
        console.error('Spectral Denoise failed:', err)
        showToast(err instanceof DocumentSwitchedError ? err.message : 'Spectral Denoise failed')
        if (wasEngaged && !engaged.value) toggleEngaged()
        return false
      } finally {
        endProcessing(pin.docId)
      }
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
          if (engaged.value && wantsAutoLearn()) learn('auto')
        })
      })
      life.onDispose(() => { profiles.clear(); tracks.clear() })
    }

    registerChainPlugin({
      id: effect.id,
      windowId,
      label: 'Spectral Denoise',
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
      reduction, threshold, smoothing, noiseMode, learnFrom, noiseSource, noiseStrip,
      engaged, delta, learning, learningStep,
      profile, profileInfo, profileStatus, profileBandsDb,
      inputLevels, outputLevels, reductionDb, inBandsDb, outBandsDb,
      hasSelection,
      toggleEngaged, toggleDelta, setReduction, setThreshold, setSmoothing, setNoiseMode,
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
