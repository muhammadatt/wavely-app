/**
 * Streamed Save in a real browser (docs/disk-backed-audio-stage-2.md, step 7):
 *
 *   1. EVERY FORMAT, STREAMED AGAINST TODAY'S SAVE. A short stereo timeline is
 *      rendered and encoded the way Save does it in memory, and then streamed
 *      (read a window at a time, encoded in the worker, written to OPFS). The
 *      two files must be the same bytes.
 *   2. TIME AND MEMORY for a long timeline, both ways, per format, and the
 *      file then written through a real writable stream and read back in
 *      upload-sized slices.
 *
 *   npm run save:check              (SAVE_CHECK_MINUTES=30 for a longer file)
 *
 * Starts `vite` on PORT unless a server already answers there. The page is
 * only where the modules load.
 */
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5248)
const URL_ = `http://localhost:${PORT}/`
const MINUTES = Number(process.env.SAVE_CHECK_MINUTES ?? 10)
const SHORT_S = 75

async function waitForServer(ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try { if ((await fetch(URL_)).ok) return true } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 400))
  }
  return false
}

let server = null
if (!(await waitForServer(1000))) {
  server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort'], { stdio: 'ignore' })
  if (!(await waitForServer(40000))) { console.error('dev server did not start'); process.exit(1) }
}

const failures = []
function check(ok, label) {
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${label}`)
  if (!ok) failures.push(label)
}
const note = label => console.log(`       ${label}`)

const executablePath = existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const profile = mkdtempSync(join(tmpdir(), 'wavely-save-check-profile-'))
const context = await chromium.launchPersistentContext(profile, { ...(executablePath ? { executablePath } : {}) })
const errors = []

/** Resident memory of every process of this browser, in bytes (Linux; 0 elsewhere). */
function browserRss() {
  try {
    const out = execSync(`ps -eo rss,args | grep -- '--user-data-dir=${profile}' | grep -v grep`, { encoding: 'utf8' })
    return out.split('\n').reduce((sum, line) => sum + (Number(line.trim().split(/\s+/)[0]) || 0), 0) * 1024
  } catch { return 0 }
}
async function watchingMemory(run) {
  const before = browserRss()
  let peak = before
  const timer = setInterval(() => { peak = Math.max(peak, browserRss()) }, 100)
  try { return { result: await run(), get peakRise() { return peak - before } } } finally { clearInterval(timer) }
}
const mb = b => `${(b / 2 ** 20).toFixed(0)} MB`

const FORMATS = [
  ['WAV 24-bit at 48 kHz', { format: 'wav', bitDepth: '24', sampleRate: 48000, bitrate: 192 }],
  ['WAV 16-bit at 44.1 kHz (resampled)', { format: 'wav', bitDepth: '16', sampleRate: 44100, bitrate: 192 }],
  ['WAV 32-bit float at 48 kHz', { format: 'wav', bitDepth: '32f', sampleRate: 48000, bitrate: 192 }],
  ['FLAC 24-bit at 48 kHz', { format: 'flac', bitDepth: '24', sampleRate: 48000, bitrate: 192 }],
  ['FLAC 16-bit at 44.1 kHz (resampled)', { format: 'flac', bitDepth: '16', sampleRate: 44100, bitrate: 192 }],
  ['MP3 192 kbps at 48 kHz', { format: 'mp3', bitDepth: '16', sampleRate: 48000, bitrate: 192 }],
  ['MP3 128 kbps at 44.1 kHz (resampled)', { format: 'mp3', bitDepth: '16', sampleRate: 44100, bitrate: 128 }],
]
const LONG = ['WAV 24-bit at 48 kHz', 'WAV 16-bit at 44.1 kHz (resampled)', 'FLAC 24-bit at 48 kHz', 'MP3 192 kbps at 48 kHz']

try {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)

  // A store on real OPFS, installed as the editor installs its own.
  await page.evaluate(async () => {
    const { renderTimelineForSave, fileBlob, fileSize, disposeFile } = await import('/src/audio/export.js')
    const { writeFileToHandle, handleOutput } = await import('/src/audio/fileSave.js')
    const { createSourceStore } = await import('/src/platform/sourceStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const { setSourceStore } = await import('/src/audio/sources.js')
    const { setRegionStreamPolicy } = await import('/src/audio/regionStream.js')
    const { audioSegment } = await import('/src/audio/operations.js')
    const disk = await openSpillStore({ sessionId: `save-check-${Math.random().toString(36).slice(2)}` })
    const store = createSourceStore({ disk })
    setSourceStore(store)
    let streaming = false
    let outputs = 0
    setRegionStreamPolicy({
      shouldStream: async () => streaming,
      budgetBytes: () => 2 ** 30,
      afterRead: () => { if (streaming) store.evict(store.ids()) },
      openOutput: () => disk.output(`check-${outputs++}`),
    })

    /** Narration-like: phrases of a buzzing voice with sibilant bursts, pauses, room noise; the sides differ. */
    function put(id, seconds, sampleRate = 48000) {
      const length = Math.round(seconds * sampleRate)
      const buffer = new AudioBuffer({ numberOfChannels: 2, length, sampleRate })
      let seed = 12345
      const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1
      const l = buffer.getChannelData(0)
      const r = buffer.getChannelData(1)
      let hp = 0
      let last = 0
      let phase = 0
      for (let i = 0; i < length; i++) {
        const t = i / sampleRate
        const phrase = Math.max(0, Math.sin(2 * Math.PI * t / 3.7)) ** 0.5
        const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.1 * t)) ** 2
        const f0 = 110 + 20 * Math.sin(t * 0.9)
        // The phase is accumulated: sin(2π·f0(t)·t) sweeps ever wider as t grows.
        phase += f0 / sampleRate
        phase -= Math.floor(phase)
        let voice = 0
        for (let h = 1; h <= 12; h++) voice += Math.sin(2 * Math.PI * h * phase) / h
        const n = rnd()
        hp = 0.9 * (hp + n - last)
        last = n
        const ess = (Math.sin(2 * Math.PI * 0.83 * t) > 0.93 ? 0.25 : 0) * hp
        const v = 0.22 * phrase * syllable * voice + phrase * ess + 0.002 * n
        l[i] = v
        r[i] = 0.8 * v + 0.001 * rnd()
      }
      store.put(id, buffer)
      return { segments: [audioSegment({ bufferId: id, duration: length / sampleRate })], duration: length / sampleRate, sampleRate }
    }

    /** Save's render. `how` 'memory' or 'stream'. */
    async function save(file, settings, how) {
      streaming = how === 'stream'
      try {
        return await renderTimelineForSave(file.segments, file.sampleRate, 2, settings)
      } finally {
        streaming = false
      }
    }

    /** Whether two rendered files hold the same bytes, read in pieces. */
    async function same(a, b) {
      const x = fileBlob(a)
      const y = fileBlob(b)
      if (x.size !== y.size) return { same: false, why: `${x.size} bytes against ${y.size}` }
      const step = 8 << 20
      for (let at = 0; at < x.size; at += step) {
        const p = new Uint8Array(await x.slice(at, at + step).arrayBuffer())
        const q = new Uint8Array(await y.slice(at, at + step).arrayBuffer())
        for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return { same: false, why: `byte ${at + i} differs` }
      }
      return { same: true, size: x.size }
    }

    /** The file written through a real writable stream, then read back in upload-sized slices. */
    async function deliver(file) {
      const root = await navigator.storage.getDirectory()
      const handle = await root.getFileHandle('save-check-delivered', { create: true })
      const t0 = performance.now()
      await writeFileToHandle(handle, file.blob ?? file.bytes, file.mime)
      const writeMs = performance.now() - t0
      const written = (await handle.getFile()).size
      const blob = fileBlob(file)
      const t1 = performance.now()
      let read = 0
      for (let at = 0; at < blob.size; at += 20 << 20) read += (await blob.slice(at, at + (20 << 20)).arrayBuffer()).byteLength
      const sliceMs = performance.now() - t1
      await root.removeEntry('save-check-delivered')
      return { writeMs, written, read, sliceMs, size: fileSize(file) }
    }
    /** Save's render straight into a real file handle (a long Save to a file): `{ ms, written, same }` against `ref`. */
    async function direct(file, settings, ref) {
      const root = await navigator.storage.getDirectory()
      // Something already there, longer than nothing: the Save must replace it whole.
      const handle = await root.getFileHandle('save-check-direct', { create: true })
      await writeFileToHandle(handle, new Uint8Array(1000).fill(7), 'application/octet-stream')
      streaming = true
      let out
      const t0 = performance.now()
      try {
        out = await renderTimelineForSave(file.segments, file.sampleRate, 2, settings, { output: () => handleOutput(handle) })
      } finally {
        streaming = false
      }
      const ms = performance.now() - t0
      const onDisk = await handle.getFile()
      const result = ref ? await same(ref, { blob: onDisk, size: onDisk.size }) : { same: true }
      await root.removeEntry('save-check-direct')
      return { ms, written: out.written === true, blob: !!out.blob, size: out.size, fileSize: onDisk.size, ...result }
    }
    window.__s = { store, put, save, same, deliver, direct, disposeFile, fileSize }
  })

  // ── 1. Every format, streamed against today's Save ────────────────────────
  note(`${SHORT_S} s of stereo at 48 kHz:`)
  await page.evaluate(s => { window.__short = window.__s.put('short', s) }, SHORT_S)
  for (const [label, settings] of FORMATS) {
    try {
      const r = await page.evaluate(async (settings) => {
        const { save, same, disposeFile } = window.__s
        const t0 = performance.now()
        const ref = await save(window.__short, settings, 'memory')
        const t1 = performance.now()
        const out = await save(window.__short, settings, 'stream')
        const t2 = performance.now()
        const result = await same(ref, out)
        const streamed = !!out.blob
        await disposeFile(out)
        const direct = await window.__s.direct(window.__short, settings, ref)
        return { ...result, streamed, memoryMs: t1 - t0, streamMs: t2 - t1, direct }
      }, settings)
      check(r.streamed && r.same, `${label}: the streamed file is today's, byte for byte${r.same ? ` (${mb(r.size)})` : `: ${r.why}`}; ${(r.memoryMs / 1000).toFixed(1)} s in memory, ${(r.streamMs / 1000).toFixed(1)} s streamed`)
      const d = r.direct
      check(d.written && !d.blob && d.same && d.size === d.fileSize, `${label}: encoded straight into a file handle it is the same file${d.same ? '' : `: ${d.why}`}, ${(d.ms / 1000).toFixed(1)} s`)
    } catch (err) {
      check(false, `${label}: ${String(err.message).split('\n')[0]}`)
    }
  }
  await page.evaluate(() => window.__s.store.delete('short'))

  // ── 2. Time and memory for a long timeline ────────────────────────────────
  note(`${MINUTES} minutes of stereo at 48 kHz (${mb(MINUTES * 60 * 48000 * 8)} of samples):`)
  await page.evaluate(s => { window.__long = window.__s.put('long', s) }, MINUTES * 60)
  await page.evaluate(() => window.__s.store.evict(['long']))
  for (const [label, settings] of FORMATS.filter(f => LONG.includes(f[0]))) {
    try {
      const streamed = await watchingMemory(() => page.evaluate(async (settings) => {
        const { save, store } = window.__s
        let most = 0
        const off = store.on('stats', (s) => { most = Math.max(most, s.residentBytes) })
        const t0 = performance.now()
        window.__out = await save(window.__long, settings, 'stream')
        off()
        return { ms: performance.now() - t0, most }
      }, settings))
      const delivered = await watchingMemory(() => page.evaluate(() => window.__s.deliver(window.__out)))
      await page.evaluate(() => window.__s.store.evict(['long']))
      const direct = await watchingMemory(() => page.evaluate(settings => window.__s.direct(window.__long, settings, window.__out), settings))
      await page.evaluate(() => window.__s.store.evict(['long']))
      await page.evaluate(() => new Promise(r => setTimeout(r, 1500)))
      const memory = await watchingMemory(() => page.evaluate(async (settings) => {
        const t0 = performance.now()
        window.__ref = await window.__s.save(window.__long, settings, 'memory')
        return { ms: performance.now() - t0 }
      }, settings))
      const r = await page.evaluate(async () => {
        const { same, disposeFile, store } = window.__s
        const result = await same(window.__ref, window.__out)
        await disposeFile(window.__out)
        window.__ref = window.__out = null
        await store.evict(['long'])
        return result
      })
      await page.evaluate(() => new Promise(r => setTimeout(r, 1500)))
      const d = delivered.result
      check(r.same && d.written === d.size && d.read === d.size,
        `${label}: ${r.same ? mb(r.size) : r.why}; streamed in ${(streamed.result.ms / 1000).toFixed(1)} s, browser memory up ${mb(streamed.peakRise)} at most (the store held ${mb(streamed.result.most)}); in memory ${(memory.result.ms / 1000).toFixed(1)} s, up ${mb(memory.peakRise)}`)
      check(direct.result.written && direct.result.same, `${label}: straight into a file handle in ${(direct.result.ms / 1000).toFixed(1)} s, memory up ${mb(direct.peakRise)} at most${direct.result.same ? '' : `: ${direct.result.why}`}`)
      note(`written to a file in ${(d.writeMs / 1000).toFixed(1)} s and read back in 20 MB slices in ${(d.sliceMs / 1000).toFixed(1)} s, memory up ${mb(delivered.peakRise)} at most`)
    } catch (err) {
      check(false, `${label}, long: ${String(err.message).split('\n')[0]}`)
    }
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} finally {
  await context.close()
  server?.kill()
  rmSync(profile, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nstreamed saves are the files today\'s Save writes')
