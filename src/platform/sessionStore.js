/**
 * Session autosave's storage: the origin private file system (OPFS), plus a
 * Web Lock per tab.
 *
 * Layout under `wavely-autosave/`:
 *   sessions/<sessionId>.a.json, .b.json   a tab's manifest, written to the two
 *                                          files in turn: a write cut short
 *                                          leaves the other one whole
 *   buffers/<bufferId>.bin                 an opened file's own bytes
 *   buffers/<bufferId>.c<n>.f32            an apply's output, one file per
 *                                          chunk of the source (sourceStore.js):
 *                                          float32, one channel after another
 *   buffers/<bufferId>.f32                 the same as ONE file, as written
 *                                          before stage 2; still read
 *
 * LIVE OR DEAD. Each tab holds the lock `wavely-autosave:<sessionId>` for as
 * long as it lives; the browser drops it when the tab closes, crashes or is
 * killed. A manifest whose lock nobody holds belongs to a tab that is gone,
 * and its files are offered back; one whose lock is held belongs to another
 * open tab and is left alone.
 *
 * Writes go through `opfsWriteWorker.js` in chunks of CHUNK_BYTES, so a long
 * file is never copied whole. Reads happen here (`getFile()` works on the main
 * thread everywhere).
 */

import { resample } from '../audio/dsp/resample.js'
import { decodeAudioFile } from '../audio/loader.js'
import { createOpfsClient, newOpfsWorker } from './opfsClient.js'

export const ROOT_DIR = 'wavely-autosave'
export const CHUNK_BYTES = 8 * 1024 * 1024
const LOCK_PREFIX = 'wavely-autosave:'

/** Whether this browser can autosave at all: OPFS, a worker to write it, and Web Locks. */
export function sessionStoreSupported(nav = globalThis.navigator) {
  return !!(nav?.storage?.getDirectory && nav?.locks?.request && typeof Worker !== 'undefined')
}

/**
 * Open the store and claim this tab's lock. Resolves null where autosave is
 * not supported.
 */
export async function openSessionStore({ sessionId, nav = globalThis.navigator } = {}) {
  if (!sessionStoreSupported(nav)) return null
  const root = await (await nav.storage.getDirectory()).getDirectoryHandle(ROOT_DIR, { create: true })
  const sessionsDir = await root.getDirectoryHandle('sessions', { create: true })
  const buffersDir = await root.getDirectoryHandle('buffers', { create: true })

  // Hold our lock for the tab's whole life. The callback's promise never
  // settles, so the lock is released only by the browser, when the tab goes.
  await new Promise((resolve) => {
    nav.locks.request(LOCK_PREFIX + sessionId, () => {
      resolve()
      return new Promise(() => {})
    })
  })

  const { writeChunks } = createOpfsClient(newOpfsWorker())

  const bufferPath = (id, kind) => [ROOT_DIR, 'buffers', `${id}.${kind === 'file' ? 'bin' : 'f32'}`]
  const chunkName = (id, n) => `${id}.c${n}.f32`
  const chunkPath = (id, n) => [ROOT_DIR, 'buffers', chunkName(id, n)]
  let manifestSlot = 0

  return {
    sessionId,

    /** Copy an opened file's bytes, a chunk at a time. */
    async writeSourceFile(id, file) {
      async function* chunks() {
        for (let at = 0; at < file.size; at += CHUNK_BYTES) {
          yield await file.slice(at, at + CHUNK_BYTES).arrayBuffer()
        }
      }
      await writeChunks(bufferPath(id, 'file'), chunks())
      return { kind: 'file', name: file.name, type: file.type || '', size: file.size }
    },

    /**
     * Store a source's samples as float32, ONE FILE PER CHUNK of `chunkFrames`
     * frames (the source store's own chunks), each channel after channel.
     * `read(channel, start, length)` resolves that stretch of one channel (the
     * source store's `read`): it serves a chunk from memory or from the audio
     * disk alike, so a source is copied a chunk at a time and never loaded
     * whole. Chunks are written in order; the manifest names the source only
     * once every one is down.
     */
    async writePcm(id, { sampleRate, channels, length, chunkFrames }, read) {
      const count = Math.max(1, Math.ceil(length / chunkFrames))
      for (let n = 0; n < count; n++) {
        const from = n * chunkFrames
        const frames = Math.min(chunkFrames, length - from)
        async function* parts() {
          for (let c = 0; c < channels; c++) {
            const data = await read(c, from, frames)
            yield data.buffer.byteLength === data.byteLength ? data.buffer : data.slice().buffer
          }
        }
        await writeChunks(chunkPath(id, n), parts())
      }
      return { kind: 'pcm', sampleRate, channels, length, chunkFrames }
    },

    /** Write this tab's manifest to the slot the last write did not use. */
    async writeManifest(manifest) {
      const slot = manifestSlot === 0 ? 'a' : 'b'
      manifestSlot = 1 - manifestSlot
      const bytes = new TextEncoder().encode(JSON.stringify(manifest)).buffer
      async function* one() { yield bytes }
      await writeChunks([ROOT_DIR, 'sessions', `${sessionId}.${slot}.json`], one())
    },

    /**
     * Replace a gone tab's manifest with `manifest` (what is still to be
     * restored after a partial restore). Written to the slot the newest
     * readable manifest is NOT in, and that one removed only once the new one
     * is flushed — so a write cut short leaves the old, whole manifest: the
     * next restore may offer a file again, but never loses one.
     */
    async replaceManifest(otherSessionId, manifest) {
      const name = slot => `${otherSessionId}.${slot}.json`
      let newest = null
      let newestAt = -Infinity
      for (const slot of ['a', 'b']) {
        try {
          const handle = await sessionsDir.getFileHandle(name(slot))
          const old = JSON.parse(await (await handle.getFile()).text())
          if ((old.savedAt ?? 0) > newestAt) { newest = slot; newestAt = old.savedAt ?? 0 }
        } catch { /* missing or torn: not the one to keep */ }
      }
      const target = newest === 'a' ? 'b' : 'a'
      const bytes = new TextEncoder().encode(JSON.stringify({ ...manifest, savedAt: Math.max(manifest.savedAt ?? 0, newestAt + 1) })).buffer
      async function* one() { yield bytes }
      await writeChunks([ROOT_DIR, 'sessions', name(target)], one())
      await sessionsDir.removeEntry(name(target === 'a' ? 'b' : 'a')).catch(() => {})
    },

    /** Every manifest on disk except this tab's, newest slot of each, with whether its tab is still open. */
    async otherManifests() {
      const held = new Set(((await nav.locks.query()).held ?? []).map(l => l.name))
      const bySession = new Map()
      for await (const [name, handle] of sessionsDir.entries()) {
        const m = /^(.+)\.(a|b)\.json$/.exec(name)
        if (!m || m[1] === sessionId || handle.kind !== 'file') continue
        let manifest = null
        try { manifest = JSON.parse(await (await handle.getFile()).text()) } catch { continue }
        const prev = bySession.get(m[1])
        if (!prev || (manifest.savedAt ?? 0) > (prev.manifest.savedAt ?? 0)) {
          bySession.set(m[1], { sessionId: m[1], manifest, alive: held.has(LOCK_PREFIX + m[1]) })
        }
      }
      return [...bySession.values()]
    },

    /**
     * Every stored buffer, complete or not: id → when a file of it was last
     * written (ms). A source's chunk files count as one buffer.
     */
    async storedBuffers() {
      const out = new Map()
      for await (const [name, handle] of buffersDir.entries()) {
        const m = /^(.+?)(?:\.c\d+)?\.(bin|f32)$/.exec(name)
        if (!m || handle.kind !== 'file') continue
        const file = await handle.getFile().catch(() => null)
        out.set(m[1], Math.max(out.get(m[1]) ?? 0, file?.lastModified ?? 0))
      }
      return out
    },

    /**
     * Load a stored buffer as an AudioBuffer: a file's bytes are decoded
     * again; float32 samples are read a channel at a time.
     */
    /** The stored bytes of an opened file, as a File under its own name. */
    async readSourceFile(id, meta) {
      const file = await (await buffersDir.getFileHandle(`${id}.bin`)).getFile()
      return new File([file], meta.name, { type: meta.type })
    },

    /** One stored chunk of a float32 buffer: a Float32Array per channel. */
    async readPcmChunk(id, meta, n) {
      const from = n * meta.chunkFrames
      const frames = Math.min(meta.chunkFrames, meta.length - from)
      const part = await (await buffersDir.getFileHandle(chunkName(id, n))).getFile()
      if (part.size !== frames * meta.channels * 4) throw new Error(`stored chunk ${n} of buffer ${id} is ${part.size} bytes`)
      const out = []
      for (let c = 0; c < meta.channels; c++) {
        out.push(new Float32Array(await part.slice(c * frames * 4, (c + 1) * frames * 4).arrayBuffer()))
      }
      return out
    },

    async readBuffer(id, meta, ctx) {
      if (meta.kind === 'file') {
        const file = await (await buffersDir.getFileHandle(`${id}.bin`)).getFile()
        const named = new File([file], meta.name, { type: meta.type })
        const decoded = await decodeAudioFile(named, ctx)
        // The stored bytes stand in for the original file from now on.
        return { buffer: decoded, sourceFile: named }
      }
      // Every buffer on a timeline is at the AudioContext's rate (a file's
      // bytes decode to it, above). Samples stored at another rate — the
      // output device changed since — are resampled to match, or a timeline
      // mixing the two would play and render at the wrong pitch.
      const channels = Array.from({ length: meta.channels }, () => new Float32Array(meta.length))
      if (meta.chunkFrames) {
        const count = Math.max(1, Math.ceil(meta.length / meta.chunkFrames))
        for (let n = 0; n < count; n++) {
          const from = n * meta.chunkFrames
          const frames = Math.min(meta.chunkFrames, meta.length - from)
          const part = await (await buffersDir.getFileHandle(chunkName(id, n))).getFile()
          if (part.size !== frames * meta.channels * 4) throw new Error(`stored chunk ${n} of buffer ${id} is ${part.size} bytes`)
          for (let c = 0; c < meta.channels; c++) {
            channels[c].set(new Float32Array(await part.slice(c * frames * 4, (c + 1) * frames * 4).arrayBuffer()), from)
          }
        }
      } else {
        // Written before sources were stored in chunks: one file for the whole buffer.
        const file = await (await buffersDir.getFileHandle(`${id}.f32`)).getFile()
        const bytesPer = meta.length * 4
        for (let c = 0; c < meta.channels; c++) {
          channels[c].set(new Float32Array(await file.slice(c * bytesPer, (c + 1) * bytesPer).arrayBuffer()))
        }
      }
      const samples = meta.sampleRate === ctx.sampleRate ? channels : channels.map(d => resample(d, meta.sampleRate, ctx.sampleRate))
      const out = ctx.createBuffer(meta.channels, samples[0].length, ctx.sampleRate)
      samples.forEach((d, c) => out.copyToChannel(d, c))
      return { buffer: out, sourceFile: null }
    },

    async deleteManifests(otherSessionId) {
      for (const slot of ['a', 'b']) {
        await sessionsDir.removeEntry(`${otherSessionId}.${slot}.json`).catch(() => {})
      }
    },

    async deleteBuffer(id) {
      for (const ext of ['bin', 'f32']) await buffersDir.removeEntry(`${id}.${ext}`).catch(() => {})
      // Chunk files are written in order, so they run from 0 with no gap.
      for (let n = 0; ; n++) {
        try { await buffersDir.removeEntry(chunkName(id, n)) } catch { break }
      }
    },
  }
}
