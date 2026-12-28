import { isRenderedSource, discardRendered, holdRendered } from '../audio/renderedSource.js'
import { reactive } from 'vue'
import { useEditorState, DocumentSwitchedError } from './useEditorState.js'
import { usePluginChain } from './usePluginChain.js'
import { captureChain } from './useChainPresets.js'
import { useEntitlements } from './useEntitlements.js'
import { useAuth } from './useAuth.js'
import { AUTH_ENABLED, SUPABASE_URL, SUPABASE_KEY } from '../auth/config.js'
import { getSupabase } from '../auth/supabaseClient.js'
import { createShareApi } from '../api/shares.js'
import { readRegion } from '../audio/regionAudio.js'
import { audioSegment, getTimelineDuration } from '../audio/operations.js'
import { encodeInWorker } from '../audio/export.js'
import {
  SHARE_MAX_SECONDS, SHARE_MP3_BITRATE, cleanShareText, cleanSharerName, defaultShareTitle,
  gatedRmsDb, listenUrl, shareMp3Rate,
} from '../audio/shareRecord.js'

/**
 * Share a before / after: the selection (or the whole file) as it is, and the
 * same span through the live Plugin Chain, both MP3, with the chain itself —
 * a listen page at `/s/<id>` (src/listen/) that plays the two in lock-step and
 * opens the recording with its chain in the editor.
 *
 * The "after" is rendered exactly as the chain's Apply renders it
 * (`renderLive`), and nothing is committed: the file is not touched. Storage
 * and its rules: supabase/migrations/20261125000000_shares.sql.
 *
 * ⚠ THE CHAIN MUST BE ON. After an Apply the chain is bypassed and the audio
 * already holds its processing, so sharing then would put processed audio on
 * both sides; the dialog says to Undo the Apply first.
 */

const state = reactive({
  open: false,
  /** '' | 'render' | 'encode' | 'record' | 'upload' | 'finish' */
  stage: '',
  busy: false,
  error: '',
  /** The last share made in this dialog: { id, url, title } */
  made: null,
  /** The user's shares, when listed: [{ id, title, seconds, ready, createdAt, url }] */
  mine: null,
  mineError: '',
  /** A short line under the dialog's actions: { text, tone: 'ok' | 'warn' } — copy and delete report here, not in toasts the dialog would cover. */
  notice: null,
})

let api = null
function shareApi() {
  if (!AUTH_ENABLED) return null
  api ??= createShareApi(getSupabase(SUPABASE_URL, SUPABASE_KEY))
  return api
}

/** Shares read by anyone (the editor's `?listen=`), with or without a session. */
export function getShareApi() {
  return shareApi()
}

const STAGE_TEXT = {
  render: 'Rendering the chain…',
  encode: 'Encoding…',
  record: 'Creating the share…',
  upload: 'Uploading…',
  finish: 'Finishing…',
}

export function useShareListen() {
  const { state: editor, pinActiveDocument } = useEditorState()
  const chain = usePluginChain()
  const entitlements = useEntitlements()

  /** The span a share would hold: the selection, or the whole file. */
  function span() {
    if (!editor.currentFile) return null
    if (editor.selection) return { start: editor.selection.start, end: editor.selection.end, whole: false }
    return { start: 0, end: getTimelineDuration(editor.segments), whole: true }
  }

  /** Why a share can't be made now, or ''. */
  function blocker() {
    if (!AUTH_ENABLED) return 'Sharing is not available in this version'
    const s = span()
    if (!s || s.end <= s.start) return 'Open a file first'
    if (s.end - s.start > SHARE_MAX_SECONDS + 1e-6) {
      return `Shares hold up to ${SHARE_MAX_SECONDS / 60} minutes — select a shorter part`
    }
    const why = chain.renderBlocker('share')
    if (why === 'Turn the chain on to share it') {
      return 'Turn the chain on to share it. If you already applied it, Undo the Apply first, so the share starts from the original.'
    }
    return why
  }

  function open() {
    if (!AUTH_ENABLED) return
    state.open = true
    state.error = ''
    state.made = null
    state.stage = ''
    state.notice = null
  }

  function close() {
    if (state.busy) return
    state.open = false
  }

  const defaultTitle = () => defaultShareTitle(editor.currentFile?.name)
  /**
   * The name a share shows by its note, to start the dialog's field with: the
   * account's display name, NEVER its email (a share is public to anyone with
   * the link). The sharer can change it or clear it.
   */
  const defaultName = () => cleanSharerName(useAuth().state.account?.user?.displayName)

  /** Render, encode, upload. Resolves to the share's URL, or null. */
  async function create({ title, note, sharerName }) {
    if (state.busy) return null
    const why = blocker()
    if (why) { state.error = why; return null }
    if (!entitlements.request('shareListen')) return null
    const text = cleanShareText(title || defaultTitle(), note)
    const { start, end } = span()
    const pin = pinActiveDocument('The share')
    const rate = editor.currentFile.sampleRate
    const channels = editor.currentFile.channels
    const slots = chain.slots.value
    // The chain as it stands when Share is pressed: what the "after" renders.
    const chainParams = JSON.parse(JSON.stringify(captureChain(slots)))

    state.busy = true
    state.error = ''
    state.made = null
    // Its streamed render is nobody's processing: an apply ending on another file must not sweep it.
    const releaseRendered = holdRendered()
    try {
      state.stage = 'render'
      const dry = await readRegion(editor.segments, start, end, rate, channels)
      const rendered = await chain.renderLive(start, end, { check: () => pin.check() })
      pin.check()
      const n = Math.min(dry[0].length, rendered.length)
      const off = dry.map(ch => ch.slice(0, n))
      // A streamed render (a small memory budget) is on disk: a share is ten
      // minutes at most, so it is read back whole.
      let on
      if (isRenderedSource(rendered)) {
        try {
          const wet = await readRegion([audioSegment({ bufferId: rendered.id, duration: rendered.duration })], 0, rendered.duration, rate, rendered.numberOfChannels)
          on = Array.from({ length: channels }, (_, c) => wet[Math.min(c, wet.length - 1)].slice(0, n))
        } finally {
          discardRendered(rendered)
        }
      } else on = Array.from({ length: channels }, (_, c) => rendered.getChannelData(Math.min(c, rendered.numberOfChannels - 1)).slice(0, n))
      const levelDb = { off: gatedRmsDb(off, rate), on: gatedRmsDb(on, rate) }

      state.stage = 'encode'
      const settings = { format: 'mp3', bitrate: SHARE_MP3_BITRATE, sampleRate: shareMp3Rate(rate), bitDepth: '16' }
      const [offMp3, onMp3] = await Promise.all([
        encodeInWorker(off, rate, settings),
        encodeInWorker(on, rate, settings),
      ])

      const id = await shareApi().create({
        ...text,
        sharerName: cleanSharerName(sharerName),
        chain: chainParams,
        seconds: n / rate,
        levelDb,
        off: new Blob([offMp3.bytes], { type: 'audio/mpeg' }),
        on: new Blob([onMp3.bytes], { type: 'audio/mpeg' }),
      }, { onStage: (s) => { state.stage = s } })

      const url = listenUrl(id, window.location.origin)
      state.made = { id, url, title: text.title }
      if (state.mine) listMine()
      return url
    } catch (err) {
      console.error('Share failed:', err)
      state.error = err instanceof DocumentSwitchedError ? err.message : (err?.message || 'The share could not be made')
      return null
    } finally {
      releaseRendered()
      state.busy = false
      state.stage = ''
    }
  }

  async function listMine() {
    state.mineError = ''
    try {
      const rows = await shareApi().listOwn()
      // Not-ready rows too: a share left half-made by a failed upload still
      // counts toward the limit, so the user must be able to see and delete it.
      state.mine = rows.map(r => ({ ...r, url: r.ready ? listenUrl(r.id, window.location.origin) : null }))
    } catch (err) {
      state.mineError = err?.message || 'Could not list your shares'
    }
  }

  /** Delete a share. `ready`: it was complete, so its audio must actually go. */
  async function remove(id, { ready = true } = {}) {
    state.notice = null
    try {
      await shareApi().remove(id, { requireAudio: ready })
      if (state.mine) state.mine = state.mine.filter(r => r.id !== id)
      if (state.made?.id === id) state.made = null
      state.notice = { text: 'Share deleted — its link no longer works (copies already cached may play for up to an hour).', tone: 'ok' }
    } catch (err) {
      state.notice = { text: err?.message || 'Could not delete the share', tone: 'warn' }
    }
  }

  async function copy(url) {
    try {
      await navigator.clipboard.writeText(url)
      state.notice = { text: 'Link copied', tone: 'ok' }
    } catch {
      window.prompt('Copy this link:', url)
    }
  }

  return {
    state, span, blocker, open, close, create, listMine, remove, copy, defaultTitle, defaultName,
    stageText: () => STAGE_TEXT[state.stage] ?? '',
    available: AUTH_ENABLED,
  }
}
