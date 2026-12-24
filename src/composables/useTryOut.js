import { nextTick, reactive } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useFileImport } from './useFileImport.js'
import { useWindows } from './useWindows.js'
import { pluginSettingsIO, writePluginSettings } from './pluginSettings.js'
import { handOffWindowSettings } from './windowHandoff.js'
import { openFromSearch, tryOutFromSearch } from '../content/marketing/index.js'
import { takeHandoffFile } from '../platform/fileHandoff.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { requestTogglePlayback } from '../ui/transportBus.js'

/**
 * "Try it on this clip": the marketing pages' link into the editor
 * (`/?try=<slug>&clip=<sample>`, built by `tryOutUrl`).
 *
 * On load the editor reads the link and starts fetching the sample's dry take,
 * and the empty state shows a card naming the effect and the clip. ONE click
 * on it opens the clip as a document, selects all of it, puts the sample's
 * settings into the effect, opens the effect's window (which engages its
 * preview, as it does for any user) and starts playback.
 *
 * ⚠ IT WAITS FOR THAT CLICK ON PURPOSE. The editor's rule is no AudioContext
 * before a user gesture — browsers start one suspended and refuse to play —
 * and arriving from a link is not a gesture. The click is, so it can also
 * start playback, which a page load could not. The fetch starts at load, so
 * the click usually has the audio in hand.
 *
 * The query is removed from the address bar once read, so a reload lands on an
 * ordinary editor rather than offering the same clip again.
 *
 * ── OPEN WITH (the task pages' upload) ──────────────────────────────────────
 * `/?open=<effect>&handoff=<key>` (`openUrl`) is the same flow on the
 * visitor's OWN file: the task page parked it in IndexedDB, it is TAKEN here at
 * load (single use — `fileHandoff.js`) and OPENED AT ONCE, with no click: it is
 * imported, all of it selected and the effect's window opened, and the editor
 * then WAITS FOR PLAY (owner, November 2026: a separate "Open it and play" step
 * on arrival read as a pointless extra screen). With no key, or one that
 * expired, the card asks for the file instead, and that file opens the same way.
 *
 * ⚠ THE ONE PLACE THE EDITOR'S AudioContext IS MADE BEFORE A GESTURE. Importing
 * decodes through it (`useFileImport`), so it exists from load here — created
 * SUSPENDED, since the browser lets no page start sound unasked, and it cannot
 * play until the visitor's Play (or a window's Preview) resumes it inside that
 * click through `getAudioContext` → `resumeIfStopped`. Decoding through an
 * OfflineAudioContext instead would need the live context's sample rate, which
 * is only known by making one: every buffer in the pool is at that rate.
 */

const state = reactive({
  /** The parsed link (`tryOutFromSearch`), or null. */
  offer: null,
  /** 'ready' | 'loading' | 'failed' */
  status: 'ready',
  /** An open-with link (`openFromSearch`) plus `fileName` once its file is in hand, or null. */
  open: null,
})

let fetched = null // Promise<Blob>
let handedOff = null // Promise<File | null>
let started = false
let autoOpened = false
/** Bumped by `dismiss`: an open-with still running when it changes commits nothing. */
let openRun = 0

/** Read the address bar once, at start-up. */
function init() {
  if (started || typeof window === 'undefined') return
  started = true
  const offer = tryOutFromSearch(window.location.search, DEV_TUNING_PANELS)
  const open = offer ? null : openFromSearch(window.location.search, DEV_TUNING_PANELS)
  const params = new URLSearchParams(window.location.search)
  if (['try', 'clip', 'open', 'handoff'].some(k => params.has(k))) {
    for (const k of ['try', 'clip', 'open', 'handoff']) params.delete(k)
    const rest = params.toString()
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`)
  }
  if (open) {
    state.open = { ...open, fileName: null }
    if (open.handoff) {
      handedOff = takeHandoffFile(open.handoff).catch((err) => {
        console.warn('Hand-off file unavailable:', err)
        return null
      })
      handedOff.then((file) => {
        if (state.open && file) state.open.fileName = file.name
        if (!file) handedOff = null
      })
    }
    return
  }
  if (!offer) return
  state.offer = offer
  fetched = fetchClip(offer)
}

/** Start fetching a sample's dry take. A failure is reported when the user clicks. */
function fetchClip(offer) {
  const p = fetch(offer.url).then((r) => {
    if (!r.ok) throw new Error(`${offer.url}: ${r.status}`)
    return r.blob()
  })
  // Keep an early failure from being "unhandled"; `start` awaits it and reports it.
  p.catch(() => {})
  return p
}

export function useTryOut() {
  init()
  const { selectAll, showToast, getAudioContext } = useEditorState()
  const { importFiles } = useFileImport()
  const { openWindow } = useWindows()

  /** Load the clip, dial in the sample, open the effect and play. Call from a click. */
  async function start() {
    const offer = state.offer
    if (!offer || state.status === 'loading') return
    state.status = 'loading'
    // Create / resume the editor's AudioContext inside the click, before the
    // fetch is awaited: once the gesture has expired Safari / iOS keep it
    // suspended and the timed play below would be silent.
    getAudioContext()
    try {
      // A fetch that failed is retried on the next click rather than awaited again.
      fetched ??= fetchClip(offer)
      const blob = await fetched
      const file = new File([blob], `${offer.sample.title} (${offer.title} demo).mp3`, { type: 'audio/mpeg' })
      const [docId] = await importFiles([file])
      if (!docId) throw new Error('the clip did not decode')
      selectAll()
      // The sample's settings over what the effect holds now (its defaults on a
      // fresh load), through the same writer a preset or a saved chain uses.
      const io = pluginSettingsIO(offer.windowId, 'solo')
      if (io) writePluginSettings(offer.windowId, 'solo', { ...io.read(), ...offer.sample.settings })
      // A window with no chain settings (Loudness Normalize) takes them on mount.
      else if (Object.keys(offer.sample.settings ?? {}).length) {
        handOffWindowSettings(offer.windowId, offer.sample.settings)
      }
      state.offer = null
      await openEffect(offer.windowId, offer.firstStep, 'the clip')
    } catch (err) {
      console.error('Try-out clip failed:', err)
      fetched = null
      state.status = 'failed'
      showToast('The demo clip could not be loaded')
    } finally {
      if (state.status === 'loading') state.status = 'ready'
    }
  }

  /**
   * Open the effect on what was just imported and, where it can be heard live,
   * play — unless `waitForPlay`, which says what to press instead.
   */
  async function openEffect(windowId, firstStep, what, waitForPlay = false) {
    openWindow(windowId)
    // Playing now would play the unprocessed audio: say what to press instead.
    if (firstStep === 'apply') {
      showToast(`Press Apply to process ${what}, then play it — Undo brings the original back`)
      return
    }
    if (firstStep === 'analyse') {
      showToast(`Press Analyse to find the hum, then play ${what}`)
      return
    }
    if (waitForPlay) {
      showToast(`${what[0].toUpperCase()}${what.slice(1)} is open — press Play to hear it`)
      return
    }
    // Let the window mount and engage its preview before the transport starts.
    await nextTick()
    setTimeout(requestTogglePlayback, 350)
  }

  /**
   * Open-with: import the handed-off file (or `file`, chosen on the card) and
   * open the effect on all of it, then wait for Play. Runs at load for a
   * handed-off file (see the header); no gesture needed, none used.
   */
  async function startOpen(file = null) {
    const open = state.open
    if (!open || state.status === 'loading') return
    state.status = 'loading'
    const run = ++openRun
    getAudioContext()
    try {
      const chosen = file ?? (handedOff ? await handedOff : null)
      if (run !== openRun) return
      if (!chosen) {
        // Nothing in hand (no key, expired, storage refused): the card asks for a file.
        if (state.open) state.open.fileName = null
        return
      }
      handedOff = null
      const [docId] = await importFiles([chosen])
      // Dismissed while it decoded: the file stays open (it is the visitor's),
      // but the effect is not opened over it.
      if (run !== openRun) return
      // importFiles has already said why (unsupported format, too big to fit);
      // the hand-off is spent, so the card asks for another file.
      if (!docId) {
        if (state.open) state.open.fileName = null
        return
      }
      selectAll()
      state.open = null
      // `open=file` (an invite's chain gift): the file alone; the shared-chain
      // card that came with it loads the chain.
      if (!open.windowId) {
        showToast('Your recording is open — load the chain on the card, then press Play')
        return
      }
      await openEffect(open.windowId, open.firstStep, 'your audio', true)
    } catch (err) {
      console.error('Open-with failed:', err)
      if (run === openRun) showToast('That file could not be opened')
    } finally {
      if (state.status === 'loading') state.status = 'ready'
    }
  }

  /**
   * Open a handed-off file without waiting for a click. Called by the empty
   * state once it is MOUNTED — so the editor shell (per-file plugin settings,
   * the window layer, the transport) is in place — never from App's setup,
   * where useTryOut is first read while that shell is still a loading chunk.
   */
  function autoOpen() {
    if (!state.open?.handoff || !handedOff || autoOpened) return
    autoOpened = true
    startOpen()
  }

  function dismiss() {
    openRun++
    if (state.status === 'loading') state.status = 'ready'
    state.offer = null
    state.open = null
    handedOff = null
  }

  return { tryOut: state, start, startOpen, autoOpen, dismiss }
}
