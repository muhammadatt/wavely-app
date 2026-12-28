import { ref } from 'vue'
import { useEditorState } from './useEditorState.js'
import { decodeAudioFile, isSupportedFormat, SUPPORTED_FORMATS, FORMAT_NAMES } from '../audio/loader.js'
import { computePeakCache } from '../audio/processing.js'
import { readSourceFormat } from '../audio/sourceFormat.js'
import { isCancellation } from '../audio/fileSave.js'
import { useWorkingFolder } from './useWorkingFolder.js'
import {
  checkImport, estimateDecodedBytes, importMessage, CLOSABLE_BYTES, isMobileDevice, memoryBudget,
  shouldStreamImport, storageRoomFor, storageMessage,
} from '../platform/memoryBudget.js'
import { streamKindOf } from '../audio/import/importFile.js'

/**
 * Shared file import. Every entry point into the app — the empty state, the
 * tab strip's "+", the files panel, and workspace drag-drop — goes through
 * here so they all produce documents the same way.
 *
 * Where the browser has the File System Access API, files are opened through
 * it rather than an <input type="file">, and drag-drop asks each item for its
 * handle. The handle is what lets the Save dialog open in the original file's
 * folder and, when the user keeps the name, write back over it. It carries
 * READ access only: nothing is written to the original until the user confirms
 * a Save that names it, and the browser then asks for write permission itself.
 */

const BASE_SAMPLES_PER_PX = 256

// Import is app-wide rather than per-component: dropping files while another
// import is running should queue behind it, not race it.
const isImporting = ref(false)
const importProgress = ref({ done: 0, total: 0 })

// A long file being opened a chunk at a time (ImportNotice.vue draws it):
// { name, fraction } while it runs, else null.
const streamingImport = ref(null)
let streamingAbort = null

/** Stop the long file being opened; nothing of it is kept. */
function cancelStreamingImport() {
  streamingAbort?.abort()
}

/**
 * Dev builds: `localStorage['wavely:stream-import'] = '1'` opens every file
 * the streaming decoders read through them, whatever its length, so the path
 * can be driven with short files (`npm run smoke`).
 */
function forceStreamImport() {
  try {
    return !!import.meta.env?.DEV && globalThis.localStorage?.getItem('wavely:stream-import') === '1'
  } catch {
    return false
  }
}

export function useFileImport() {
  const {
    createDocument, getAudioContext, setPeakCache, showToast, poolBytes, clipOnlyBytes, clearClips, freeMemory,
    canStreamImport, importStreamedDocument,
  } = useEditorState()

  /**
   * Whether a file's decoded audio fits in this device's memory budget
   * (memoryBudget.js), with the files already open. `tell()` shows the warning
   * or the refusal. A file whose length cannot be read is let through.
   * @returns {Promise<{ action: 'ok'|'warn'|'refuse', newBytes: number|null, budgetBytes: number, tell: (noStream?: string|null) => void }>}
   */
  async function checkFits(file, sourceFormat, sampleRate) {
    let newBytes = null
    try {
      newBytes = await estimateDecodedBytes(file, { sourceFormat, sampleRate })
    } catch (err) {
      console.warn(`Couldn't read the length of ${file.name}:`, err)
    }
    const mobile = isMobileDevice()
    const budgetBytes = memoryBudget()
    const check = () => checkImport({
      newBytes, fileBytes: file.size, poolBytes: poolBytes.value, budgetBytes, mobile,
    })
    let { action, peakBytes } = check()
    if (action !== 'ok') {
      // Other files, older undo steps and spare clipboards can wait on disk:
      // move them there and judge the file against what has to stay.
      await freeMemory()
      ;({ action, peakBytes } = check())
    }
    const clipBytes = action === 'refuse' ? clipOnlyBytes() : 0
    const messageFor = noStream => importMessage(action, {
      fileName: file.name, newBytes, peakBytes, poolBytes: poolBytes.value, clipBytes, budgetBytes, mobile, noStream,
    })
    // The Clipboards panel needs an open file, which there may not be here.
    const clear = clipBytes < CLOSABLE_BYTES ? null : {
      label: 'Clear clipboards',
      run: () => { clearClips(); showToast('Clipboards cleared. Try opening the file again.') },
    }
    const tell = (noStream = null) => {
      const message = messageFor(noStream)
      if (message) showToast(message, action === 'refuse' ? 12000 : 9000, { tone: 'warn', action: clear })
    }
    // Known to need resampling: its header names a rate that is not the editor's.
    const resampled = sourceFormat?.sampleRate > 0 && sourceFormat.sampleRate !== sampleRate
    return { action, newBytes, budgetBytes, mobile, resampled, tell }
  }

  /**
   * Open a file a chunk at a time, straight to disk (audio/import): for a
   * file too long to decode in memory. Resolves the new document's
   * `{ docId }`; `{ fallback: 'format' | 'disk' }` when this file or this
   * browser cannot be streamed (the caller decodes it the old way, under the
   * old limits, and says why); or 'refused' / 'failed' / 'cancelled', already
   * explained to the user.
   */
  async function openStreamed(file, { handle, sourceFormat, newBytes, activate }) {
    let kind = null
    try { kind = await streamKindOf(file) } catch { /* unreadable: the old way reports it */ }
    if (!kind) return { fallback: 'format' }
    if (!(await canStreamImport())) return { fallback: 'disk' }
    const room = await storageRoomFor(newBytes)
    if (!room.ok) {
      showToast(storageMessage({ fileName: file.name, newBytes, freeBytes: room.freeBytes }), 12000, { tone: 'warn' })
      return 'refused'
    }
    streamingAbort = new AbortController()
    streamingImport.value = { name: file.name, fraction: 0 }
    try {
      const result = await importStreamedDocument(file, {
        activate, sourceFormat, sourceHandle: handle ?? null, kind,
        signal: streamingAbort.signal,
        onProgress: (fraction) => { if (streamingImport.value) streamingImport.value = { name: file.name, fraction } },
      })
      if (result.ok) return result
      if (result.reason === 'unsupported') return { fallback: 'format' }
      if (result.reason === 'cancelled') return 'cancelled'
      if (result.reason === 'disk') {
        showToast(`${file.name} could not be opened: the browser’s storage is full. Close other files, or free some disk space.`, 12000, { tone: 'warn' })
        return 'refused'
      }
      console.error(`Failed to open ${file.name}:`, result.message)
      return 'failed'
    } finally {
      streamingImport.value = null
      streamingAbort = null
    }
  }

  /**
   * Decode files and open each as a new document.
   * @param {Iterable<File | { file: File, handle?: FileSystemFileHandle|null }>} files
   * @param {{ activateFirst?: boolean }} [options]
   * @returns {Promise<string[]>} ids of the documents created
   */
  async function importFiles(files, { activateFirst = true } = {}) {
    const list = Array.from(files ?? []).map(f => (f && f.file ? f : { file: f, handle: null }))
    if (list.length === 0) return []

    const supported = list.filter(e => isSupportedFormat(e.file))
    const rejected = list.length - supported.length
    if (rejected > 0) {
      showToast(
        supported.length === 0
          ? `Unsupported format — expected ${FORMAT_NAMES.join(', ')}`
          : `Skipped ${rejected} unsupported file${rejected === 1 ? '' : 's'}`
      )
    }
    if (supported.length === 0) return []

    isImporting.value = true
    importProgress.value = { done: 0, total: supported.length }

    const createdIds = []
    const failed = []
    const refused = []

    try {
      // Sequential rather than parallel: decoding is memory-hungry (32-bit
      // float PCM is ~10 MB per minute per channel) and decoding a dropped
      // folder of chapters all at once is a reliable way to kill the tab.
      for (const [i, { file, handle }] of supported.entries()) {
        // The header first: it is cheap, the Save dialog wants it, and the
        // memory check below needs its channel count.
        let sourceFormat = null
        try {
          sourceFormat = await readSourceFormat(file)
        } catch (err) {
          console.warn(`Couldn't read the header of ${file.name}:`, err)
        }

        let audioBuffer
        try {
          const ctx = getAudioContext()
          // Will it fit? Checked BEFORE decoding: on a phone, decoding a file
          // that does not fit kills the tab and every open file with it.
          const fits = await checkFits(file, sourceFormat, ctx.sampleRate)
          // Long, or more than memory would take: not decoded in memory at all.
          let noStream = null
          if (forceStreamImport() || shouldStreamImport(fits)) {
            const opened = await openStreamed(file, {
              handle, sourceFormat, newBytes: fits.newBytes, activate: activateFirst && createdIds.length === 0,
            })
            if (opened.fallback) noStream = opened.fallback
            else {
              if (opened === 'failed') failed.push(file.name)
              else if (opened === 'refused') refused.push(file.name)
              else if (opened !== 'cancelled') createdIds.push(opened.docId)
              importProgress.value = { done: i + 1, total: supported.length }
              continue
            }
          }
          fits.tell(noStream)
          if (fits.action === 'refuse') {
            refused.push(file.name)
            importProgress.value = { done: i + 1, total: supported.length }
            continue
          }
          audioBuffer = await decodeAudioFile(file, ctx)
        } catch (err) {
          console.error(`Failed to decode ${file.name}:`, err)
          failed.push(file.name)
          importProgress.value = { done: i + 1, total: supported.length }
          continue
        }

        const { docId, bufferId } = createDocument(file.name, audioBuffer, {
          // Activate the first successful import so the user lands on
          // something; later files open behind it without stealing focus.
          activate: activateFirst && createdIds.length === 0,
          sourceFormat,
          sourceHandle: handle ?? null,
          // Kept so session autosave can store the file's bytes, not its decoded samples.
          sourceFile: file,
        })
        createdIds.push(docId)

        try {
          const cache = await computePeakCache(audioBuffer, BASE_SAMPLES_PER_PX)
          setPeakCache(bufferId, cache)
        } catch (err) {
          console.warn(`Failed to compute peak cache for ${file.name}:`, err)
        }

        importProgress.value = { done: i + 1, total: supported.length }
      }
    } finally {
      isImporting.value = false
    }

    if (failed.length > 0) {
      showToast(
        failed.length === 1
          ? `Couldn't load ${failed[0]}`
          : `Couldn't load ${failed.length} files`
      )
    } else if (createdIds.length > 1) {
      showToast(`Opened ${createdIds.length} files`)
    }

    return createdIds
  }

  /**
   * Import a drop. Each item's handle has to be REQUESTED during the drop event
   * itself — the DataTransfer is emptied once the handler returns — so every
   * `getAsFileSystemHandle()` call is made synchronously here and awaited after.
   */
  async function importDataTransfer(dataTransfer) {
    const items = Array.from(dataTransfer?.items ?? []).filter(item => item.kind === 'file')
    if (items.length === 0) return importFiles(dataTransfer?.files)

    const pending = items.map(item => ({
      file: item.getAsFile(),
      handle: typeof item.getAsFileSystemHandle === 'function'
        ? item.getAsFileSystemHandle().catch(() => null)
        : null,
    }))
    const entries = []
    for (const p of pending) {
      if (!p.file) continue
      const handle = await p.handle
      // A dropped folder yields a directory handle; only file handles can be
      // written back to.
      entries.push({ file: p.file, handle: handle?.kind === 'file' ? handle : null })
    }
    return importFiles(entries)
  }

  /** Open the OS file picker and import whatever comes back. */
  async function promptForFiles({ multiple = true } = {}) {
    if (typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function') {
      let handles
      try {
        const startIn = useWorkingFolder().folder.value
        handles = await window.showOpenFilePicker({
          ...(startIn ? { startIn } : {}),
          multiple,
          types: [{
            description: 'Audio',
            accept: { 'audio/*': SUPPORTED_FORMATS.map(ext => `.${ext}`) },
          }],
        })
      } catch (err) {
        if (isCancellation(err)) return []
        // A picker that refuses outright (a sandboxed iframe, a policy) should
        // not leave the user with no way in: fall back to the plain input.
        console.warn('Open picker failed, falling back to file input:', err)
        return promptWithInput(multiple)
      }
      const entries = []
      for (const handle of handles) {
        try {
          entries.push({ file: await handle.getFile(), handle })
        } catch (err) {
          console.error(`Couldn't read ${handle.name}:`, err)
        }
      }
      return importFiles(entries)
    }
    return promptWithInput(multiple)
  }

  function promptWithInput(multiple) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'audio/*'
    input.multiple = multiple
    input.style.display = 'none'
    input.addEventListener('change', () => {
      importFiles(input.files)
      input.remove()
    })
    document.body.appendChild(input)
    input.click()
  }

  return {
    importFiles, importDataTransfer, promptForFiles, isImporting, importProgress,
    streamingImport, cancelStreamingImport,
  }
}
