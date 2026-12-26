/**
 * What both editor shells — the desktop EditorScreen and the mobile
 * MobileEditorScreen — need from the editor around them, so the two cannot
 * drift apart: per-file plugin settings, the keyboard shortcuts (a phone can
 * have a keyboard too), the unsaved-work guard on leaving the page, and
 * dropping files onto the workspace.
 *
 * `installEditorShell()` is called once, from the setup of the shell that is
 * mounted; its listeners live as long as that shell.
 */
import { onMounted, onUnmounted, ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { useFileImport } from './useFileImport.js'
import { useFileSave } from './useFileSave.js'
import { useWindows } from './useWindows.js'
import { installPerFilePluginSettings } from './perFilePluginSettings.js'
import { useMobileSheets } from './useMobileSheets.js'
import { useFormFactor } from './useFormFactor.js'
import { useTransientNav } from './useTransientNav.js'
import { DEV_TUNING_PANELS } from '../devFlags.js'
import { useMarkers } from './useMarkers.js'
import { requestTogglePlayback } from '../ui/transportBus.js'
import { createBackGuard } from '../platform/backGuard.js'
import { takeEdgeSwipe, clearEdgeSwipe } from '../platform/edgeSwipe.js'
import { dismissTopOverlay } from '../ui/backDismiss.js'
import { useAccountScreen } from './useAccountScreen.js'
import { useSessionAutosave } from './useSessionAutosave.js'

// Controls that take Up / Down themselves, so the waveform's vertical zoom
// leaves those keys alone while one has focus.
const ARROW_KEY_CONTROLS = 'input, select, [role=slider], [role=spinbutton], [role=listbox], [role=option], [role=menu], [role=menuitem], [role=tab], [role=radio], [role=radiogroup]'

export function installEditorShell() {
  const {
    state, appState, performCut, performCopy, performPaste,
    undo, redo, canUndo, canRedo, hasSelection, hasClipboard, hasFile,
    selectAll, clearSelection, setPlayhead, totalDuration,
    closeRail, openCommandPalette, closeCommandPalette, closeContextMenu,
    documents, cycleDocument, setActiveDocument, closeDocument,
    documentHasUnsavedWork, anyUnsavedWork, activeDoc, showToast,
    dropMarker, editBlockedByProcessing,
  } = useEditorState()

  // Audio that tabs closed earlier (or crashed) had moved to disk is worth
  // nothing without them: clear it out, without opening a disk of our own.
  onMounted(() => {
    setTimeout(() => {
      import('../platform/spillStore.js').then(m => m.removeDeadSpillSessions()).catch(() => {})
    }, 4000)
  })

  // `]` / `[` step by hit; `}` / `{` extend the selection to one.
  const { nextHit, prevHit, extendToNextHit, extendToPrevHit } = useTransientNav()
  installPerFilePluginSettings()
  const { promptForFiles } = useFileImport()
  const { saveDocument, saveDocumentAs } = useFileSave()
  const { closeTopWindow, anyWindowOpen, onlyAlongsideOpen } = useWindows()
  const { fileSheetOpen, closeFileSheet, effectsMenuOpen, closeEffectsMenu } = useMobileSheets()
  const { layout, isPhone } = useFormFactor()
  // The export dialog is a scrim over everything, so it belongs on the Escape
  // ladder and in `modalOpen` with the other dialogs. Its refs are
  // module-level, so this instance sees the one the panel opened.
  const { exportOpen, closeExport, isExporting } = useMarkers()

  const NUDGE_SECONDS = 1
  const NUDGE_SECONDS_COARSE = 5

  // A shortcut must never reach the timeline from inside a text field — the guard
  // belongs on every branch, not just the clipboard ones.
  function isTextField(target) {
    return !!target.closest?.('input, textarea, select, [contenteditable="true"]')
  }

  // The Escape ladder, top layer first. Floating windows sit above the dialogs
  // because they're the thing the user most recently reached for.
  function closeTopModal() {
    if (appState.contextMenu) { closeContextMenu(); return true }
    if (appState.commandPaletteOpen) { closeCommandPalette(); return true }
    // The phone's Effects menu and file switcher sit above the plugin windows.
    // The menu catches its own Escape while focus is in it; on a phone it
    // opens without focus, so the ladder closes it too.
    if (effectsMenuOpen.value) { closeEffectsMenu(); return true }
    if (fileSheetOpen.value) { closeFileSheet(); return true }
    // Not while it is writing files: a half-written archive is worse than a
    // dialog that will not close.
    if (exportOpen.value) { if (!isExporting.value) closeExport(); return true }
    if (closeTopWindow()) return true
    if (appState.saveDialog) { appState.saveDialog = null; return true }
    if (appState.filesPanelOpen) { appState.filesPanelOpen = false; return true }
    return false
  }

  function handleKeydown(e) {
    // Shift changes e.key's case ('z' → 'Z'), so match on the lowered key
    // throughout or every Shift-modified shortcut silently never fires.
    const key = e.key.toLowerCase()
    const inText = isTextField(e.target)
    // ⚠ EVERY SCRIM BELONGS HERE. The export dialog was missing, so Ctrl+Z,
    // M, Space, Delete and the bracket keys all reached the document under
    // it — four undos took the markers to 0 while the dialog went on listing
    // three rows and offering to export them.
    const modalOpen = anyWindowOpen.value || appState.commandPaletteOpen ||
      appState.contextMenu || appState.filesPanelOpen ||
      appState.saveDialog || effectsMenuOpen.value || exportOpen.value

    // Escape — close the top modal, then the selection, then the rail.
    if (e.key === 'Escape') {
      if (closeTopModal()) { e.preventDefault(); return }
      // The phone's tool sheet (a rail view) covers the waveform, so it is the
      // top thing on screen: it closes before the selection it acts on clears.
      if (layout.value === 'mobile' && state.railOperation) { closeRail(); e.preventDefault(); return }
      if (hasSelection.value) { clearSelection(); e.preventDefault(); return }
      if (state.activeTool) { closeRail(); e.preventDefault() }
      return
    }

    // Ctrl+K opens search. Deliberately above the modalOpen guard so it still
    // works with a plugin window open — that's the point of a command palette.
    if ((e.ctrlKey || e.metaKey) && key === 'k') {
      if (!hasFile.value) return
      e.preventDefault()
      openCommandPalette()
      return
    }

    // Up / Down still reach the waveform while only the windows that sit beside
    // it are open (the analyzer, Statistics): they are there to be read while
    // working on the waveform. Never from inside such a window.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !inText && !e.altKey && !e.ctrlKey && !e.metaKey &&
        anyWindowOpen.value && onlyAlongsideOpen.value && !e.target?.closest?.('.win-frame') &&
        !appState.commandPaletteOpen && !appState.contextMenu && !appState.filesPanelOpen &&
        !appState.saveDialog && !effectsMenuOpen.value && !exportOpen.value &&
        !e.target?.closest?.(ARROW_KEY_CONTROLS)) {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent(e.key === 'ArrowUp' ? 'wavely:vertical-zoom-in' : 'wavely:vertical-zoom-out'))
      return
    }

    if (modalOpen || inText) return

    // ── Document-level shortcuts ──────────────────────────────────────────────
    // These sit above the hasFile guard on purpose: opening a file and switching
    // between files must work when the editor is empty or busy processing.
    if ((e.ctrlKey || e.metaKey) && key === 'o') {
      e.preventDefault()
      promptForFiles()
      return
    }

    // Ctrl+S / Ctrl+Shift+S. Above the hasFile guard's siblings for the same
    // reason Ctrl+O is: saving is a document-level action, and the browser's own
    // "save this page" is never what someone means with a file open here.
    if ((e.ctrlKey || e.metaKey) && key === 's') {
      if (!hasFile.value) return
      e.preventDefault()
      if (e.shiftKey) saveDocumentAs()
      else saveDocument()
      return
    }

    if ((e.ctrlKey || e.metaKey) && key === 'e') {
      if (!hasFile.value) return
      e.preventDefault()
      // Export lives in the files panel: open it with this file ticked.
      appState.filesPanelTickActive = true
      appState.filesPanelOpen = true
      return
    }

    if ((e.ctrlKey || e.metaKey) && key === 'p') {
      if (documents.value.length === 0) return
      e.preventDefault()
      appState.filesPanelOpen = true
      return
    }

    // Document navigation deliberately avoids Ctrl+Tab, Ctrl+W and Ctrl+1..9:
    // browsers reserve all three and preventDefault does not reclaim them, so
    // binding them would either do nothing or — for Ctrl+W — close the page and
    // discard every open document. Ctrl+Alt+… is not reserved.
    if ((e.ctrlKey || e.metaKey) && e.altKey) {
      if (e.code === 'ArrowRight' || e.code === 'ArrowLeft') {
        if (documents.value.length < 2) return
        e.preventDefault()
        cycleDocument(e.code === 'ArrowRight' ? 1 : -1)
        return
      }

      // Match on e.code so the digits work regardless of keyboard layout.
      const digit = /^Digit([1-9])$/.exec(e.code)
      if (digit) {
        const docs = documents.value
        if (docs.length === 0) return
        e.preventDefault()
        const n = Number(digit[1])
        const target = n === 9 ? docs[docs.length - 1] : docs[n - 1]
        if (target) setActiveDocument(target.id)
        return
      }

      if (e.code === 'KeyW') {
        const doc = activeDoc.value
        if (!doc) return
        e.preventDefault()
        if (documentHasUnsavedWork(doc.id) &&
            !window.confirm(`"${doc.name}" has unsaved edits. Close it anyway?`)) return
        closeDocument(doc.id)
        return
      }
    }

    // Nothing below should reach the timeline while a job is in flight on this
    // document (its timeline is about to be replaced) or when nothing is open.
    if (state.isProcessing || !hasFile.value) return

    // Space — play/pause (handled in TransportBar via event bus). Focus lands on
    // whichever button was last clicked, and in an editor Space means transport,
    // not "press that button again".
    if (e.code === 'Space') {
      e.preventDefault()
      if (e.target instanceof HTMLElement && e.target !== document.body) e.target.blur()
      requestTogglePlayback()
      return
    }

    // M — drop a marker at the playhead. Unmodified, because it is the one
    // marker action used often enough mid-listen to deserve a bare letter:
    // the gesture is "hear the boundary, hit M, keep listening". Cool Edit
    // gives its Add Cue the same treatment with F8 (manual p. 88).
    if (!e.ctrlKey && !e.metaKey && !e.altKey && key === 'm') {
      // ⚠ GATED WITH THE PANELS. Markers are release: 'dev' in the registry,
      // which hides the rail panel — but this shortcut and the waveform's
      // marker lane reach the user on their own, so without this a production
      // build let you drop markers you could see and drag but had no panel to
      // name, list or export. A feature is hidden only when every way in is.
      if (!DEV_TUNING_PANELS) return
      e.preventDefault()
      if (totalDuration.value <= 0) return
      // Before the null, or a refusal during a render reports the wrong
      // cause — see addPoint in useMarkers.js.
      if (editBlockedByProcessing()) return
      if (dropMarker() === null) showToast('There is already a marker here')
      return
    }

    // ] and [ — step the playhead to the next / previous hit; } and { extend
    // the selection to it. TwistedWave's "Move Cursor to Transient" and its
    // Shift-Tab (manual §4.8), on different keys: see useTransientNav.js for
    // why Tab itself is not available in a browser.
    if (!e.ctrlKey && !e.metaKey && !e.altKey && '[]{}'.includes(e.key)) {
      // Hit navigation is the Beat Slicer's detector and calibration, so it
      // is hidden with it.
      if (!DEV_TUNING_PANELS) return
      e.preventDefault()
      if (editBlockedByProcessing()) return
      const forward = e.key === ']' || e.key === '}'
      const extend = e.key === '{' || e.key === '}'
      if (extend) (forward ? extendToNextHit : extendToPrevHit)()
      else (forward ? nextHit : prevHit)()
      return
    }

    // Ctrl+Z — undo
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && key === 'z') {
      e.preventDefault()
      if (canUndo.value) undo()
      return
    }

    // Ctrl+Shift+Z or Ctrl+Y — redo
    if ((e.ctrlKey || e.metaKey) && ((e.shiftKey && key === 'z') || key === 'y')) {
      e.preventDefault()
      if (canRedo.value) redo()
      return
    }

    // Ctrl+A — select all, matching the SelectionBar button
    if ((e.ctrlKey || e.metaKey) && key === 'a') {
      e.preventDefault()
      selectAll()
      return
    }

    // Ctrl+X — cut selection
    if ((e.ctrlKey || e.metaKey) && key === 'x') {
      if (!hasSelection.value) return
      e.preventDefault()
      performCut()
      return
    }

    // Ctrl+C — copy selection. Left alone when the user is copying page text
    // (a filename, a measurement from the report) rather than audio.
    if ((e.ctrlKey || e.metaKey) && key === 'c') {
      const textSelected = !window.getSelection()?.isCollapsed
      if (!hasSelection.value || textSelected) return
      e.preventDefault()
      performCopy()
      return
    }

    // Ctrl+V — paste at playhead
    if ((e.ctrlKey || e.metaKey) && key === 'v') {
      if (!hasClipboard.value) return
      e.preventDefault()
      performPaste(state.playhead)
      return
    }

    if (e.ctrlKey || e.metaKey) return

    // Delete / Backspace — same operation as the toolbar's Cut, so the clipboard
    // is written here too. There is no separate non-clipboard removal.
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!hasSelection.value) return
      e.preventDefault()
      performCut()
      return
    }

    // Arrow keys — nudge the playhead; Home / End jump to the edges.
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      const step = e.shiftKey ? NUDGE_SECONDS_COARSE : NUDGE_SECONDS
      setPlayhead(state.playhead + (e.key === 'ArrowRight' ? step : -step))
      return
    }
    // Up / Down — taller / shorter waveform (vertical zoom).
    // Not from a control that uses these keys itself (a slider, a list, a tab).
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (e.altKey || e.target?.closest?.(ARROW_KEY_CONTROLS)) return
      e.preventDefault()
      window.dispatchEvent(new CustomEvent(e.key === 'ArrowUp' ? 'wavely:vertical-zoom-in' : 'wavely:vertical-zoom-out'))
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      setPlayhead(0)
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      setPlayhead(totalDuration.value)
      return
    }

    // + / = — zoom in
    if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('wavely:zoom-in'))
      return
    }

    // - — zoom out
    if (e.key === '-') {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('wavely:zoom-out'))
    }
  }

  // The browser's own guard, for the ways out of the app that aren't the close
  // button: reload, back, closing the tab. It can only ask the generic question —
  // the string is ignored by every current browser — but it is the difference
  // between losing an hour's edits to a stray Ctrl+W and being asked first.
  function handleBeforeUnload(e) {
    if (!anyUnsavedWork.value) return
    e.preventDefault()
    e.returnValue = ''
  }

  // The system Back gesture (Android: a swipe in from either edge) closed the
  // installed app outright, taking unsaved work with it. On a phone, a touch
  // screen or the installed app, Back closes the top sheet / menu / window
  // instead, and leaves only when it is pressed twice (platform/backGuard.js).
  const standalone = () => !!window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator?.standalone === true
  const coarse = () => !!window.matchMedia?.('(pointer: coarse)').matches
  const accountScreen = useAccountScreen()
  const { autosave, flushNow: flushAutosave } = useSessionAutosave()
  // A drag the OS took as Back (a waveform drag started at the screen's side,
  // platform/edgeSwipe.js): the waveform has already put the selection back, so
  // the Back does nothing, and the first time it says why.
  const EDGE_SWIPE_TIP_KEY = 'wavely:edge-swipe-tip-shown'
  function absorbEdgeSwipe() {
    if (!takeEdgeSwipe()) return false
    let shown = false
    try { shown = localStorage.getItem(EDGE_SWIPE_TIP_KEY) === '1' } catch { /* storage unavailable */ }
    if (!shown) {
      try { localStorage.setItem(EDGE_SWIPE_TIP_KEY, '1') } catch { /* storage unavailable */ }
      showToast('That swipe started at the screen’s side, which is your phone’s Back gesture, so nothing was changed. Grab edges from inside the selection, or scroll so the end sits away from the side.', 6000)
    }
    return true
  }
  const onAnyPointerDown = () => clearEdgeSwipe()
  const onVisibility = () => { if (document.visibilityState === 'hidden') clearEdgeSwipe() }

  const backGuard = createBackGuard({
    enabled: () => layout.value === 'mobile' || isPhone || standalone() || coarse(),
    absorb: absorbEdgeSwipe,
    closeTop() {
      // Overlays a component owns (the ⋯ menu, the sign-in and upgrade
      // dialogs) sit on top of everything, the dashboard included.
      if (dismissTopOverlay()) return true
      // The account dashboard covers everything. Opened from a link (its hash
      // already in the URL at load), Back lands on an entry that still carries
      // the hash, and the dashboard would stay up while the guard counted down
      // to leaving: close it here instead.
      if (accountScreen.state.open) { accountScreen.close(); return true }
      if (closeTopModal()) return true
      if (state.railOperation || state.activeTool) { closeRail(); return true }
      return false
    },
    onArmed() {
      // A second Back may come within the second: write the backup now
      // rather than when its 1.5 s wait runs out.
      flushAutosave()
      // Never promise the backup: the write is still running, and a buffer
      // that fails to store is skipped without stopping autosave. Running, it
      // is a best effort; stopped or unsupported, there is none.
      const backingUp = autosave.available && !autosave.stopped
      const atRisk = anyUnsavedWork.value && !backingUp
      let note = ''
      if (anyUnsavedWork.value) {
        note = backingUp
          ? ' Unsaved edits should be offered back next time — save to be sure.'
          : ' Unsaved edits will be lost — save first.'
      }
      showToast(`Go back again to close the editor.${note}`, 2500, { tone: atRisk ? 'warn' : 'ok' })
    },
  })

  onMounted(() => {
    window.addEventListener('keydown', handleKeydown)
    window.addEventListener('beforeunload', handleBeforeUnload)
    // Capture, so it runs before the waveform's own pointerdown — which, for a
    // touch that the OS then cancels, is what marks the edge swipe again.
    window.addEventListener('pointerdown', onAnyPointerDown, true)
    document.addEventListener('visibilitychange', onVisibility)
    backGuard.install()
  })

  onUnmounted(() => {
    window.removeEventListener('keydown', handleKeydown)
    window.removeEventListener('beforeunload', handleBeforeUnload)
    window.removeEventListener('pointerdown', onAnyPointerDown, true)
    document.removeEventListener('visibilitychange', onVisibility)
    backGuard.uninstall()
  })
}

/**
 * Dropping files anywhere on the workspace opens them. Returns the handlers
 * for the shell's root element and whether a drag is over it (for the overlay).
 */
export function useWorkspaceDrop() {
  const { importDataTransfer } = useFileImport()
  // ── Workspace-wide drag-drop ────────────────────────────────────────────────
  // Dropping was previously only possible on the empty state, which is why a new
  // file needed a page refresh. The whole workspace is a drop target now.
  const isDragOver = ref(false)
  const dragDepth = ref(0)

  function hasFiles(e) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files')
  }

  function onDragEnter(e) {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth.value++
    isDragOver.value = true
  }

  function onDragOver(e) {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave(e) {
    if (!hasFiles(e)) return
    dragDepth.value--
    if (dragDepth.value <= 0) { dragDepth.value = 0; isDragOver.value = false }
  }

  function onDrop(e) {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth.value = 0
    isDragOver.value = false
    importDataTransfer(e.dataTransfer)
  }

  return { isDragOver, onDragEnter, onDragOver, onDragLeave, onDrop }
}
