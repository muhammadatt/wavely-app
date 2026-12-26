/**
 * Chunked sources in a real browser (docs/disk-backed-audio-stage-2.md, step 2):
 *
 *   1. THE PLAYBACK GRAPH, RENDERED OFFLINE. The plan playback.js schedules
 *      (one source node per chunk piece, audio/playbackPlan.js) is started in
 *      an OfflineAudioContext and compared with the timeline's own samples:
 *      every frame must be identical, at the joins between chunks above all.
 *      Passes that start on a context frame and between two, small chunks and
 *      the real 2^19-frame ones.
 *   2. The old scheduling (one node per segment) of the same passes, for
 *      comparison: it interpolated every pass that did not start on a frame.
 *   3. OPFS with 1,000 chunk files in one session directory: written, listed,
 *      evicted, read cold, loaded back, deleted, and a dead tab's swept.
 *   4. Chunk length against load time and file count, for one minute of
 *      stereo: what settles SOURCE_CHUNK_FRAMES.
 *   5. Session autosave's chunk files, and a pre-chunk file still restored.
 *   6. With --long: three hours of stereo at the real chunk length (about
 *      1,000 files, 4 GB), timed.
 *
 *   npm run chunks:check [-- --long]
 *
 * Starts `vite` on PORT unless a server already answers there. The page is
 * only where the modules are loaded; the editor is not driven.
 */
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5244)
const URL_ = `http://localhost:${PORT}/`
const LONG = process.argv.includes('--long')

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
// A profile on disk: Playwright's default context keeps OPFS in memory.
const profile = mkdtempSync(join(tmpdir(), 'wavely-chunks-check-'))
const context = await chromium.launchPersistentContext(profile, executablePath ? { executablePath } : {})
const errors = []

async function openTab(sessionId) {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)
  await page.evaluate(async (sessionId) => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES } = await import('/src/platform/sourceStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const sources = await import('/src/audio/sources.js')
    const { planPlayback } = await import('/src/audio/playbackPlan.js')
    const { renderRegionToBuffer } = await import('/src/audio/regionRender.js')
    const ops = await import('/src/audio/operations.js')
    const noise = (length, channels, rate, seed) => {
      const buffer = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: rate })
      let x = seed
      for (let c = 0; c < channels; c++) {
        const d = buffer.getChannelData(c)
        for (let i = 0; i < length; i++) { x = (x * 1664525 + 1013904223) >>> 0; d[i] = x / 2 ** 31 - 1 }
      }
      return buffer
    }
    window.__c = { createSourceStore, SOURCE_CHUNK_FRAMES, openSpillStore, sources, planPlayback, renderRegionToBuffer, ops, noise, sessionId }
  }, sessionId)
  return page
}

try {
  const page = await openTab('chunks-a')

  // ── 1 and 2. The playback graph, rendered offline ─────────────────────────
  const graph = await page.evaluate(async () => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES, sources, planPlayback, renderRegionToBuffer, ops, noise } = window.__c
    const rate = 48000
    // A start time does not always convert back to a whole frame in doubles,
    // and the node is then interpolated by ~1e-12 of a frame (playbackPlan.js).
    // Anything past this is a real error: a wrong, missing or doubled sample.
    const TOLERANCE = 1e-9
    const rows = []
    for (const [label, chunkFrames, seconds] of [['4,096-frame chunks', 4096, 3], ['real 2^19-frame chunks', SOURCE_CHUNK_FRAMES, 25]]) {
      const store = createSourceStore({ chunkFrames })
      const prev = sources.setSourceStore(store)
      try {
        const length = rate * seconds
        store.put('A', noise(length, 2, rate, 7))
        store.put('B', noise(rate, 1, rate, 9))
        const f = n => n / rate
        // Cuts on the sample grid, as every edit makes them; a mono clip between two stereo runs.
        const segments = ops.recalcOutputStarts([
          ops.audioSegment({ bufferId: 'A', sourceStart: f(1000), sourceEnd: f(Math.floor(length * 0.6) + 17) }),
          ops.silenceSegment({ duration: f(777) }),
          ops.audioSegment({ bufferId: 'B', sourceStart: f(100), sourceEnd: f(30001) }),
          ops.audioSegment({ bufferId: 'A', sourceStart: f(Math.floor(length * 0.3)), sourceEnd: f(length) }),
        ])
        const total = Math.round(ops.getTimelineDuration(segments) * rate)
        const duration = total / rate
        const pieces = planPlayback(segments, 0, duration, 0, rate).length

        async function play(plan, frames) {
          const ctx = new OfflineAudioContext(2, frames, rate)
          for (const piece of plan) {
            const node = ctx.createBufferSource()
            node.buffer = piece.buffer
            node.connect(ctx.destination)
            node.start(piece.when, piece.offset, piece.duration)
          }
          return ctx.startRendering()
        }
        /** The old scheduling: one node per segment, in seconds. Needs a whole buffer per source. */
        function oldPlan(from, to, at) {
          const whole = new Map()
          const bufferOf = (id) => {
            if (!whole.has(id)) {
              const info = sources.sourceInfo(id)
              const b = new AudioBuffer({ length: info.length, numberOfChannels: info.channels, sampleRate: info.sampleRate })
              for (let c = 0; c < info.channels; c++) sources.copySamples(id, c, 0, info.length, b.getChannelData(c))
              whole.set(id, b)
            }
            return whole.get(id)
          }
          const out = []
          for (const seg of segments) {
            const segEnd = seg.outputStart + ops.getSegmentDuration(seg)
            if (segEnd <= from || seg.outputStart >= to || !seg.sourceBufferId) continue
            const playLen = Math.min(segEnd, to) - Math.max(seg.outputStart, from)
            out.push({
              buffer: bufferOf(seg.sourceBufferId),
              when: at + Math.max(0, seg.outputStart - from),
              offset: seg.sourceStart + Math.max(0, from - seg.outputStart),
              duration: playLen - 1e-4 / rate,
            })
          }
          return out.filter(p => p.duration > 0)
        }

        const cases = [
          ['from the start, on a frame', 0, duration, 128 * 3 / rate],
          ['from the middle of a segment, on a frame', f(54321), duration, 0.1],
          ['a region, on a frame', f(2000), f(total - 3333), 128 * 40 / rate],
          ['from between two samples', (54321.4) / rate, duration, 128 * 3 / rate],
          ['at a context time between two frames', f(777), duration, (128 * 3 + 0.37) / rate],
        ]
        for (const [name, from, to, at] of cases) {
          const first = Math.round(from * rate)
          const last = Math.min(total, Math.round(to * rate))
          const start = Math.round((at - from) * rate) + first
          const frames = start + (last - first) + 256
          const heard = await play(planPlayback(segments, from, to, at, rate), frames)
          const want = renderRegionToBuffer(segments, first / rate, last / rate, rate, 2)
          let wrong = 0
          let inexact = 0
          let worst = 0
          let stray = 0
          for (let c = 0; c < 2; c++) {
            const h = heard.getChannelData(c)
            for (let i = 0; i < last - first; i++) {
              const d = Math.abs(h[start + i] - want[c][i])
              if (d > 0) { inexact++; if (d > worst) worst = d }
              if (d > TOLERANCE) wrong++
            }
            for (let i = 0; i < start; i++) if (h[i] !== 0) stray++
            for (let i = start + (last - first); i < frames; i++) if (h[i] !== 0) stray++
          }
          // The old scheduling of the same pass, against the same samples.
          const before = await play(oldPlan(from, to, at), frames)
          let oldWrong = 0
          for (let c = 0; c < 2; c++) {
            const h = before.getChannelData(c)
            for (let i = 0; i < last - first; i++) if (Math.abs(h[start + i] - want[c][i]) > TOLERANCE) oldWrong++
          }
          rows.push({ label, name, frames: (last - first) * 2, wrong, inexact, worst, stray, oldWrong })
        }
        rows.push({ label, pieces })
      } finally {
        sources.setSourceStore(prev)
      }
    }
    return rows
  })
  for (const row of graph) {
    if (row.pieces) { note(`${row.label}: a whole pass is ${row.pieces} source nodes`); continue }
    check(row.wrong === 0 && row.stray === 0,
      `${row.label}, ${row.name}: ${row.frames} samples are the timeline's` +
      (row.wrong || row.stray ? ` — ${row.wrong} WRONG, ${row.stray} outside the pass` : '') +
      (row.inexact ? ` (${row.inexact} off by at most ${row.worst.toExponential(1)})` : ' (every one identical)') +
      `; one node per segment: ${row.oldWrong ? `${row.oldWrong} wrong` : 'right'}`)
  }

  // ── 3. 1,000 chunk files ──────────────────────────────────────────────────
  const many = await page.evaluate(async () => {
    const { createSourceStore, openSpillStore, noise, sessionId } = window.__c
    const disk = await openSpillStore({ sessionId })
    if (!disk) return null
    window.__c.disk = disk
    // 1,000 chunks of 2^14 frames, stereo: 131 kB a file, 131 MB in all.
    const chunkFrames = 1 << 14
    const store = createSourceStore({ chunkFrames, disk })
    const length = chunkFrames * 1000 - 5000
    const buffer = noise(length, 2, 48000, 3)
    const keep = [buffer.getChannelData(0).slice(), buffer.getChannelData(1).slice()]
    const t = {}
    let t0 = performance.now()
    store.put('big', buffer)
    t.cut = performance.now() - t0
    t0 = performance.now()
    const persisted = await store.persist('big')
    t.write = performance.now() - t0
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wavely-spill')).getDirectoryHandle(sessionId)
    t0 = performance.now()
    let files = 0
    let bytes = 0
    for await (const [, handle] of dir.entries()) { files++; bytes += (await handle.getFile()).size }
    t.list = performance.now() - t0
    t0 = performance.now()
    const gone = await store.evict('big')
    t.evict = performance.now() - t0
    t0 = performance.now()
    const cold = await store.read('big', 1, chunkFrames * 500 - 100, 48000)
    t.coldSecond = performance.now() - t0
    const coldOk = cold.every((v, i) => v === keep[1][chunkFrames * 500 - 100 + i])
    t0 = performance.now()
    await store.ensureResident('big')
    t.load = performance.now() - t0
    let same = true
    for (let c = 0; c < 2 && same; c++) {
      const back = new Float32Array(length)
      store.copySamples('big', c, 0, length, back)
      for (let i = 0; i < length; i++) if (back[i] !== keep[c][i]) { same = false; break }
    }
    const usage = (await navigator.storage.estimate()).usage ?? 0
    t0 = performance.now()
    store.delete('big')
    let left = files
    for (let tries = 0; tries < 200 && left > 0; tries++) {
      await new Promise(r => setTimeout(r, 50))
      left = 0
      for await (const _ of dir.keys()) left++ // eslint-disable-line no-unused-vars
    }
    t.remove = performance.now() - t0
    return { persisted, files, bytes, expected: length * 2 * 4, gone, coldOk, same, left, usage, t, stats: { ...store.stats } }
  })
  check(!!many, 'the audio disk opens (OPFS, Web Locks and a worker are there)')
  if (many) {
    const ms = v => `${v.toFixed(0)} ms`
    check(many.persisted && many.files === 1000 && many.bytes === many.expected, `1,000 chunk files written (${(many.bytes / 1e6).toFixed(0)} MB), each the right size`)
    check(many.gone.length === 1 && many.coldOk, 'evicted, one second read cold across chunk files is identical')
    check(many.same, 'loaded back, every sample is identical')
    check(many.left === 0 && many.stats.count === 0 && many.stats.diskBytes === 0, 'deleting the source removes all 1,000 files')
    note(`cut into chunks ${ms(many.t.cut)}, written ${ms(many.t.write)}, directory listed with sizes ${ms(many.t.list)}, evicted ${ms(many.t.evict)}, ` +
      `1 s cold ${ms(many.t.coldSecond)}, loaded ${ms(many.t.load)}, deleted ${ms(many.t.remove)}`)
  }

  // A dead tab's 1,000 files are swept by the next tab to open.
  if (many) {
    await page.evaluate(async () => {
      const { createSourceStore, disk, noise } = window.__c
      const chunkFrames = 1 << 12
      const store = createSourceStore({ chunkFrames, disk })
      store.put('left', noise(chunkFrames * 1000, 1, 48000, 5))
      await store.persist('left')
    })
    await page.close()
    const next = await openTab('chunks-b')
    await next.waitForTimeout(500)
    const swept = await next.evaluate(async () => {
      const t0 = performance.now()
      const disk = await window.__c.openSpillStore({ sessionId: window.__c.sessionId })
      window.__c.disk = disk
      const ms = performance.now() - t0
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('wavely-spill')
      const names = []
      for await (const name of root.keys()) names.push(name)
      return { names, ms }
    })
    check(!swept.names.includes('chunks-a'), `a closed tab's 1,000 chunk files are swept when the next tab opens its disk (${swept.ms.toFixed(0)} ms)`)

    // ── 4. Chunk length against load time and file count ────────────────────
    const lengths = await next.evaluate(async () => {
      const { createSourceStore, disk, noise } = window.__c
      const rate = 48000
      const buffer = noise(rate * 60, 2, rate, 11)
      const rows = []
      for (const power of [16, 17, 18, 19, 20, 21]) {
        const chunkFrames = 1 << power
        const store = createSourceStore({ chunkFrames, disk })
        const id = `len-${power}`
        store.put(id, buffer)
        let t0 = performance.now()
        await store.persist(id)
        const write = performance.now() - t0
        await store.evict(id)
        // Load ONE chunk, as playback will ask for it: the median of five.
        const one = []
        const middle = Math.floor(store.shape(id).chunks / 2)
        for (let k = 0; k < 5; k++) {
          t0 = performance.now()
          await store.read(id, 0, middle * chunkFrames, Math.min(chunkFrames, buffer.length - middle * chunkFrames))
          one.push(performance.now() - t0)
        }
        one.sort((a, b) => a - b)
        t0 = performance.now()
        await store.ensureResident(id)
        const load = performance.now() - t0
        rows.push({ chunkFrames, seconds: chunkFrames / rate, files: store.shape(id).chunks, perHour: Math.ceil(3600 * rate / chunkFrames), mb: chunkFrames * 8 / 1e6, write, oneChannelChunk: one[2], load })
        store.delete(id)
        await new Promise(r => setTimeout(r, 300))
      }
      return rows
    })
    note('chunk length against one minute of stereo (48 kHz):')
    for (const r of lengths) {
      note(`  2^${Math.log2(r.chunkFrames)} frames (${r.seconds.toFixed(1)} s, ${r.mb.toFixed(1)} MB stereo): ${r.files} files a minute, ${r.perHour} an hour; ` +
        `written ${r.write.toFixed(0)} ms, one chunk of one channel read ${r.oneChannelChunk.toFixed(1)} ms, all loaded ${r.load.toFixed(0)} ms`)
    }
    check(lengths.every(r => r.load > 0), 'every chunk length round-trips')

    // ── Session autosave: chunk files, and a file written before them ───────
    const saved = await next.evaluate(async () => {
      const { createSourceStore, disk, noise } = window.__c
      const { openSessionStore } = await import('/src/platform/sessionStore.js')
      const session = await openSessionStore({ sessionId: 'chunks-autosave' })
      const rate = 48000
      const chunkFrames = 5000
      const store = createSourceStore({ chunkFrames, disk })
      const buffer = noise(23456, 2, rate, 21)
      const keep = [0, 1].map(c => buffer.getChannelData(c).slice())
      store.put('new', buffer)
      // Half of it out of memory: autosave copies cold chunks from the audio disk.
      await store.evict('new')
      const meta = await session.writePcm('new', store.shape('new'), (c, start, n) => store.read('new', c, start, n))
      // What a build before chunked sources wrote: one file, channel after channel.
      const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wavely-autosave')).getDirectoryHandle('buffers')
      const w = await (await dir.getFileHandle('old.f32', { create: true })).createWritable()
      await w.write(keep[0]); await w.write(keep[1]); await w.close()
      const names = async () => { const out = []; for await (const name of dir.keys()) out.push(name); return out.sort() }
      const files = await names()
      const stored = [...(await session.storedBuffers()).keys()].sort()
      const ctx = { sampleRate: rate, createBuffer: (channels, length, sampleRate) => new AudioBuffer({ numberOfChannels: channels, length, sampleRate }) }
      const same = (b) => b.length === 23456 && [0, 1].every(c => b.getChannelData(c).every((v, i) => v === keep[c][i]))
      const chunked = same((await session.readBuffer('new', meta, ctx)).buffer)
      const legacy = same((await session.readBuffer('old', { kind: 'pcm', sampleRate: rate, channels: 2, length: 23456 }, ctx)).buffer)
      await session.deleteBuffer('new')
      await session.deleteBuffer('old')
      store.delete('new')
      return { meta, files, stored, chunked, legacy, left: await names() }
    })
    check(saved.files.join() === 'new.c0.f32,new.c1.f32,new.c2.f32,new.c3.f32,new.c4.f32,old.f32' && saved.meta.chunkFrames === 5000,
      `autosave writes a source as one file per chunk (${saved.files.length - 1} files), from chunks that are out of memory`)
    check(saved.stored.join() === 'new,old', 'its chunk files count as one stored buffer')
    check(saved.chunked, 'restored from chunk files, every sample is identical')
    check(saved.legacy, 'a single .f32 written before chunked sources still restores identically')
    check(saved.left.length === 0, 'deleting a stored buffer removes every chunk file')

    // ── 5. Three hours at the real chunk length ─────────────────────────────
    if (LONG) {
      const long = await next.evaluate(async () => {
        const { createSourceStore, SOURCE_CHUNK_FRAMES, disk } = window.__c
        const rate = 48000
        const store = createSourceStore({ disk })
        // Put an hour at a time: one three-hour AudioBuffer is 4 GB, more than a tab holds twice.
        const hour = rate * 3600
        const t = { write: 0, load: 0, chunks: 0 }
        let ok = true
        for (let h = 0; h < 3 && ok; h++) {
          const buffer = new AudioBuffer({ length: hour, numberOfChannels: 2, sampleRate: rate })
          for (let c = 0; c < 2; c++) {
            const d = buffer.getChannelData(c)
            for (let i = 0; i < hour; i += rate) d.fill((c ? -1 : 1) * ((h * hour + i) / (3 * hour)), i, i + rate)
          }
          const id = `hour-${h}`
          store.put(id, buffer)
          let t0 = performance.now()
          ok = (await store.evict(id)).length === 1
          t.write += performance.now() - t0
          t.chunks += store.shape(id).chunks
        }
        const t0 = performance.now()
        const cold = await store.read('hour-2', 1, hour - rate * 10, rate)
        t.coldSecond = performance.now() - t0
        ok = ok && cold.every(v => v === cold[0]) && cold[0] === Math.fround(-((2 * hour + hour - rate * 10) / (3 * hour)))
        const t1 = performance.now()
        await store.ensureResident('hour-1')
        t.load = performance.now() - t1
        for (const id of store.ids()) store.delete(id)
        await new Promise(r => setTimeout(r, 2000))
        return { ok, t, chunkFrames: SOURCE_CHUNK_FRAMES, diskState: store.stats.diskState, why: store.lastDiskError && `${store.lastDiskError.name}: ${store.lastDiskError.message}` }
      })
      check(long.ok && long.diskState === 'ok',
        `three hours of stereo in ${long.t.chunks} chunk files: written in ${(long.t.write / 1000).toFixed(1)} s, one hour loaded in ${(long.t.load / 1000).toFixed(1)} s, ` +
        `one second read cold in ${long.t.coldSecond.toFixed(0)} ms` + (long.why ? ` — ${long.why}` : ''))
    }
  }

  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`)
} finally {
  await context.close()
  rmSync(profile, { recursive: true, force: true })
  server?.kill()
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nchunked source checks passed')
