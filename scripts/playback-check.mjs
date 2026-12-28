/**
 * Rolling playback in a real browser (docs/disk-backed-audio-stage-2.md, step 3):
 *
 *   1. THE ROLLING SCHEDULER, RENDERED OFFLINE. The scheduler plays into an
 *      OfflineAudioContext that is suspended every 100 ms to pump it, with the
 *      file's audio ON DISK (real OPFS) and loaded as the playhead nears it.
 *      The render must be the timeline's own samples: a whole pass, a loop
 *      whose start has left memory by the time it wraps, and an underrun (one
 *      chunk held back), which must be a pause with no sample lost or repeated.
 *   2. How long one chunk takes to load from OPFS.
 *   3. UNDERRUNS AGAINST CHUNK LOAD TIME. Ten minutes of audio played on a
 *      clock running 40x, every chunk cold, with the disk slowed so it reads
 *      one chunk in a set time (stated in playback seconds), one at a time.
 *   4. A real AudioContext for 14 s from cold: time to first sound, and no
 *      stall across the chunk boundary.
 *   5. (Step 4.) Three hours of stereo, all on disk, played through on a fast
 *      clock under the editor's windows and a small budget: how much audio is
 *      in memory meanwhile. Then 24 timelines playing at once from one store.
 *      PLAYBACK_CHECK_HOURS=0.5 shortens the first.
 *
 *   npm run playback:check
 *
 * Starts `vite` on PORT unless a server already answers there. The page is
 * only where the modules are loaded; the editor is not driven.
 */
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5245)
const URL_ = `http://localhost:${PORT}/`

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
const profile = mkdtempSync(join(tmpdir(), 'wavely-playback-check-'))
const context = await chromium.launchPersistentContext(profile, {
  ...(executablePath ? { executablePath } : {}),
  args: ['--autoplay-policy=no-user-gesture-required'],
})
const errors = []

try {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)

  const opened = await page.evaluate(async () => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES } = await import('/src/platform/sourceStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const sources = await import('/src/audio/sources.js')
    const { createPlaybackScheduler } = await import('/src/audio/playbackScheduler.js')
    const { renderRegionToBuffer } = await import('/src/audio/regionRender.js')
    const ops = await import('/src/audio/operations.js')
    const real = await openSpillStore({ sessionId: 'playback-check' })
    if (!real) return false

    /**
     * The real disk, with what a test needs to watch and slow it: reads in
     * flight, a delay before a chunk's first read, and chunks held back until
     * the test lets them through.
     */
    function slowDisk() {
      const state = { inFlight: 0, loads: 0, delayMs: 0, gated: new Map() }
      // One chunk at a time, as a slow disk reads: a delay per chunk in
      // parallel would be a disk that is slow to answer yet infinitely wide.
      let queue = Promise.resolve()
      const disk = {
        ...real,
        async read(id, at, n) {
          if (at === 0) {
            state.loads++
            const gate = state.gated.get(id)
            if (gate) await gate.promise
          }
          state.inFlight++
          try {
            if (at === 0 && state.delayMs > 0) {
              const mine = queue.then(() => new Promise(r => setTimeout(r, state.delayMs)))
              queue = mine
              await mine
            }
            return await real.read(id, at, n)
          } finally {
            state.inFlight--
          }
        },
      }
      /** Hold `id`'s reads back; returns the function that lets them through. */
      state.gate = (id) => {
        let open
        const promise = new Promise((resolve) => { open = resolve })
        state.gated.set(id, { promise })
        return () => { state.gated.delete(id); open() }
      }
      /** Resolve once no read has been in flight for a few turns of the event loop. */
      state.idle = async () => {
        for (let quiet = 0; quiet < 3;) {
          await new Promise(r => setTimeout(r, 0))
          quiet = state.inFlight === 0 ? quiet + 1 : 0
        }
      }
      return { disk, state }
    }

    const noise = (length, channels, rate, seed) => {
      const buffer = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: rate })
      let x = seed
      for (let c = 0; c < channels; c++) {
        const d = buffer.getChannelData(c)
        for (let i = 0; i < length; i++) { x = (x * 1664525 + 1013904223) >>> 0; d[i] = x / 2 ** 31 - 1 }
      }
      return buffer
    }

    /** Everything not held by the scheduler leaves memory (written to disk first). */
    async function evictAll(store) {
      store.setHot([])
      for (const id of store.ids()) await store.evict(id)
    }

    window.__p = { createSourceStore, SOURCE_CHUNK_FRAMES, sources, createPlaybackScheduler, renderRegionToBuffer, ops, slowDisk, noise, evictAll }
    return true
  })
  check(opened, 'the audio disk opens (OPFS, Web Locks and a worker are there)')
  if (!opened) throw new Error('no audio disk in this browser')

  // ── 1. The rolling scheduler, rendered offline, audio loaded from disk ────
  const offline = await page.evaluate(async () => {
    const { createSourceStore, sources, createPlaybackScheduler, renderRegionToBuffer, ops, slowDisk, noise, evictAll } = window.__p
    const rate = 48000
    const TOLERANCE = 1e-9   // see playbackPlan.js: a start time is not always a whole frame in doubles
    const rows = []

    /**
     * Play `plays(scheduler)` into an offline context of `seconds`, pumping
     * every 100 ms with the disk allowed to finish in between, and evicting
     * whatever the scheduler does not hold. `at(t, fn)` runs `fn` at a pump.
     */
    async function render({ seconds, segments, store, state, plays, hooks = [] }) {
      const ctx = new OfflineAudioContext(1, Math.round(seconds * rate), rate)
      const events = []
      const scheduler = createPlaybackScheduler({
        context: ctx,
        output: ctx.destination,
        timerMs: 0,
        isHidden: () => false,
        onTransport: (at, from) => events.push({ kind: 'transport', at, from }),
        onWaiting: waiting => events.push({ kind: waiting ? 'stall' : 'resume', at: ctx.currentTime }),
        onError: (err) => events.push({ kind: 'error', message: String(err?.message ?? err) }),
      })
      let residentMost = 0
      const step = async (t) => {
        for (const hook of hooks) if (!hook.done && t >= hook.at) { hook.done = true; hook.run() }
        scheduler.pump()
        await state.idle()
        await evictAll(store)
        await state.idle()
        scheduler.pump()
        for (const id of store.ids()) residentMost = Math.max(residentMost, store.meta(id).residentChunks)
      }
      for (let k = 1; k * 0.1 < seconds; k++) {
        const t = k * 0.1
        ctx.suspend(t).then(() => step(t)).then(() => ctx.resume())
      }
      // Play with the audio in memory, then drop all the scheduler does not
      // hold: from here on every chunk it needs comes from disk. (Evicted
      // before Play, the pass would begin with a cold start's pause.)
      await store.ensureResident(store.ids())
      plays(scheduler, segments)
      await evictAll(store)
      const out = (await ctx.startRendering()).getChannelData(0)
      scheduler.stop()
      return { out, events, residentMost }
    }

    /** Samples of `out` from `at` that differ from `want` from `from`, over `n` frames. */
    function wrong(out, at, want, from, n) {
      let count = 0
      for (let i = 0; i < n; i++) if (Math.abs(out[at + i] - want[from + i]) > TOLERANCE) count++
      return count
    }
    const silent = (out, a, b) => { for (let i = a; i < b; i++) if (out[i] !== 0) return false; return true }

    for (const [label, chunkFrames] of [['4,096-frame chunks', 4096], ['real 2^19-frame chunks', window.__p.SOURCE_CHUNK_FRAMES]]) {
      const { disk, state } = slowDisk()
      const store = createSourceStore({ chunkFrames, disk })
      const prev = sources.setSourceStore(store)
      try {
        const length = rate * 58
        store.put('A', noise(length, 1, rate, 7))
        const chunks = store.shape('A').chunks
        const f = n => n / rate
        const segments = ops.recalcOutputStarts([
          ops.audioSegment({ bufferId: 'A', sourceStart: f(1000), sourceEnd: f(rate * 30 + 17) }),
          ops.silenceSegment({ duration: f(777) }),
          ops.audioSegment({ bufferId: 'A', sourceStart: f(rate * 12), sourceEnd: f(length) }),
        ])
        const total = Math.round(ops.getTimelineDuration(segments) * rate)
        const timeline = renderRegionToBuffer(segments, 0, total / rate, rate, 1)[0]

        // A whole pass of 76 s would take long to render; play 50 s of it from 5 s in.
        {
          const from = 5 * rate + 321
          const n = 50 * rate
          const r = await render({ seconds: 51, segments, store, state, plays: s => s.start(segments, f(from), f(from + n)) })
          rows.push({
            label, name: 'a 50 s pass, every chunk loaded from disk as the playhead nears it',
            ok: wrong(r.out, 0, timeline, from, n) === 0 && silent(r.out, n, r.out.length) && !r.events.some(e => e.kind !== 'transport'),
            detail: `${wrong(r.out, 0, timeline, from, n)} wrong of ${n}; ${r.events.filter(e => e.kind === 'stall').length} stalls; ` +
              `at most ${r.residentMost} of ${chunks} chunks in memory; ${state.loads} chunk loads`,
          })
        }

        // A 45 s loop: its first chunk is let go after it has played, and is back before the wrap.
        {
          const a = 2 * rate
          const n = 45 * rate
          const before = state.loads
          const r = await render({ seconds: 100, segments: null, store, state, plays: s => s.start(segments, f(a), f(a + n), { loop: true, loopStart: f(a) }) })
          const bad = wrong(r.out, 0, timeline, a, n) + wrong(r.out, n, timeline, a, n) + wrong(r.out, 2 * n, timeline, a, 100 * rate - 2 * n)
          rows.push({
            label, name: 'a 45 s loop, twice round: the wrap lands on the frame the pass ends',
            ok: bad === 0 && !r.events.some(e => e.kind === 'stall' || e.kind === 'error'),
            detail: `${bad} wrong of ${100 * rate}; ${r.events.filter(e => e.kind === 'stall').length} stalls; ${state.loads - before} chunk loads ` +
              `(a pass is ${Math.ceil(n / chunkFrames)} chunks, so the loop start was loaded again for each wrap)`,
          })
        }

        // An underrun: one chunk held back until 6 s after it was due. It lies
        // more than 20 s in, or it would be held (and in memory) from Play.
        {
          const hole = Math.floor((rate * 25) / chunkFrames)        // the chunk source second 25 is in
          const due = (hole * chunkFrames - 1000) / rate             // when its first frame sounds (from 0)
          const open = state.gate(`A.c${hole}`)
          const r = await render({
            seconds: 43, segments, store, state,
            plays: s => s.start(segments, 0, 30),
            hooks: [{ at: due + 6, run: open }],
          })
          const stall = r.events.find(e => e.kind === 'stall')
          const resume = r.events.filter(e => e.kind === 'transport').at(-1)
          const dueFrame = hole * chunkFrames - 1000
          const at = Math.round((resume?.at ?? 0) * rate)
          const n = 30 * rate - dueFrame
          const bad = wrong(r.out, 0, timeline, 0, dueFrame) + wrong(r.out, at, timeline, dueFrame, Math.min(n, r.out.length - at))
          rows.push({
            label, name: 'an underrun (a chunk 6 s late): a pause, then on from the very sample',
            ok: !!stall && r.events.filter(e => e.kind === 'stall').length === 1 && bad === 0 && silent(r.out, dueFrame, at)
              && Math.abs(resume.from - dueFrame / rate) < 1e-9 && at - dueFrame > 5.9 * rate && at - dueFrame < 6.3 * rate,
            detail: `${bad} wrong; stalled at ${stall?.at.toFixed(2)} s for audio due at ${due.toFixed(2)} s, resumed at ${resume?.at.toFixed(2)} s; ` +
              `${((at - dueFrame) / rate).toFixed(2)} s of silence, no sample lost or repeated`,
          })
        }
        store.delete('A')
        await new Promise(r => setTimeout(r, 300))
      } finally {
        sources.setSourceStore(prev)
      }
    }
    return rows
  })
  for (const row of offline) check(row.ok, `${row.label}, ${row.name} (${row.detail})`)

  // ── 2 and 3. Chunk load time, and underruns against it ────────────────────
  const fast = await page.evaluate(async () => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES, sources, createPlaybackScheduler, ops, slowDisk, evictAll } = window.__p
    const rate = 48000
    const SPEED = 40
    const { disk, state } = slowDisk()
    const store = createSourceStore({ disk })
    const prev = sources.setSourceStore(store)
    try {
      // Ten minutes of stereo, put a minute at a time (a ramp: cheap to make).
      const minute = rate * 60
      const segs = []
      for (let m = 0; m < 10; m++) {
        const buffer = new AudioBuffer({ length: minute, numberOfChannels: 2, sampleRate: rate })
        for (let c = 0; c < 2; c++) buffer.getChannelData(c).fill((m + 1) / 16)
        store.put(`m${m}`, buffer)
        segs.push(ops.audioSegment({ bufferId: `m${m}`, sourceStart: 0, sourceEnd: 60 }))
      }
      const segments = ops.recalcOutputStarts(segs)
      await evictAll(store)
      const chunks = store.stats.chunkCount

      // One chunk from disk, timed: every chunk once.
      const times = []
      for (const id of store.ids()) {
        for (let n = 0; n < store.shape(id).chunks; n++) {
          const t0 = performance.now()
          await store.ensureChunks(id, n)
          times.push(performance.now() - t0)
        }
        await store.evict(id)
      }
      times.sort((a, b) => a - b)
      const load = { median: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)], max: times.at(-1), n: times.length, mb: SOURCE_CHUNK_FRAMES * 8 / 1e6 }

      // The same scheduler on a clock running SPEED times real time. Its nodes
      // do nothing; what is real is the store, the disk and the loading.
      const rows = []
      for (const loadSeconds of [0, 4, 8, 10, 12, 16, 24]) {
        await evictAll(store)
        state.delayMs = loadSeconds * 1000 / SPEED
        const t0 = performance.now()
        const ctx = {
          get currentTime() { return (performance.now() - t0) / 1000 * SPEED },
          sampleRate: rate,
          createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() {} }),
        }
        const stalls = []
        let failed = null
        const scheduler = createPlaybackScheduler({
          context: ctx, output: {}, timerMs: 0, isHidden: () => false,
          onWaiting: (waiting) => { if (waiting) stalls.push({ from: ctx.currentTime }); else stalls.at(-1).to = ctx.currentTime },
          onError: (err) => { failed = String(err?.message ?? err) },
        })
        // Start at a time when the first chunk has had no chance to load: a cold Play.
        scheduler.start(segments, 0, null)
        await new Promise((resolve) => {
          const timer = setInterval(() => {
            scheduler.pump()
            if (failed || scheduler.ended() || !scheduler.running) { clearInterval(timer); resolve() }
          }, 4)
        })
        scheduler.stop()
        const [first, ...later] = stalls
        rows.push({
          loadSeconds, failed,
          coldStart: first ? first.to - first.from : 0,
          underruns: later.length,
          stalled: later.reduce((sum, s) => sum + (s.to - s.from), 0),
        })
      }
      state.delayMs = 0
      for (const id of store.ids()) store.delete(id)
      await new Promise(r => setTimeout(r, 500))
      return { load, rows, chunks, SPEED }
    } finally {
      sources.setSourceStore(prev)
    }
  })
  check(fast.load.n === fast.chunks, `one chunk (${fast.load.mb.toFixed(1)} MB stereo) loads from OPFS in ${fast.load.median.toFixed(1)} ms ` +
    `(median of ${fast.load.n}; 95th percentile ${fast.load.p95.toFixed(1)}, worst ${fast.load.max.toFixed(1)})`)
  note(`ten minutes (${fast.chunks} chunks), every chunk cold, on a clock running ${fast.SPEED}x; a chunk plays for 10.9 s:`)
  for (const r of fast.rows) {
    note(`  a disk that reads a chunk in ${r.loadSeconds ? `${r.loadSeconds} s` : 'its own time'}: Play waits ${r.coldStart.toFixed(2)} s, ` +
      `${r.underruns} underruns${r.underruns ? ` (${r.stalled.toFixed(1)} s stalled in all, ${(r.underruns * 6).toFixed(0)} an hour)` : ''}` +
      (r.failed ? ` — FAILED: ${r.failed}` : ''))
  }
  const quick = fast.rows.filter(r => r.loadSeconds <= 8)
  check(quick.every(r => r.underruns === 0 && !r.failed), 'no underrun while the disk reads a chunk in 8 s or less')
  check(fast.rows.every(r => !r.failed), 'a disk slower than playback stalls and resumes; it never fails or skips')

  // ── 4. A real AudioContext, from cold ─────────────────────────────────────
  const live = await page.evaluate(async () => {
    const { createSourceStore, sources, createPlaybackScheduler, ops, slowDisk, noise, evictAll } = window.__p
    const { disk } = slowDisk()
    const ctx = new AudioContext()
    await ctx.resume()
    const rate = ctx.sampleRate
    const store = createSourceStore({ disk })
    const prev = sources.setSourceStore(store)
    try {
      store.put('A', noise(rate * 30, 2, rate, 5))
      const segments = [ops.audioSegment({ bufferId: 'A', sourceStart: 0, sourceEnd: 30, outputStart: 0 })]
      await evictAll(store)
      const quiet = ctx.createGain()
      quiet.gain.value = 0
      quiet.connect(ctx.destination)
      const waits = []
      let firstSound = null
      const scheduler = createPlaybackScheduler({
        context: ctx, output: quiet, isHidden: () => false,
        onWaiting: w => waits.push({ w, t: performance.now() }),
        onTransport: (at) => { firstSound = { at, clock: ctx.currentTime, t: performance.now() } },
      })
      const t0 = performance.now()
      const c0 = ctx.currentTime
      scheduler.start(segments, 0, null)
      const cold = scheduler.waiting
      await new Promise(r => setTimeout(r, 14000))
      const out = {
        state: ctx.state, rate, cold,
        advanced: ctx.currentTime - c0,
        // From Play to the context time the first node sounds at.
        firstSoundMs: (firstSound.t - t0) + (firstSound.at - firstSound.clock) * 1000,
        stalls: waits.filter(e => e.w).length,
        position: scheduler.positionAt(ctx.currentTime),
        held: scheduler.heldKeys.length,
        resident: store.meta('A').residentChunks,
      }
      scheduler.stop()
      store.delete('A')
      await ctx.close()
      return out
    } finally {
      sources.setSourceStore(prev)
    }
  })
  check(live.state === 'running' && live.advanced > 13, `a real AudioContext ran (${live.rate} Hz, ${live.advanced.toFixed(1)} s)`)
  check(live.cold && live.stalls === 1, `Play from audio on disk waits once, ${live.firstSoundMs.toFixed(0)} ms to first sound, and not again across the chunk boundary`)
  check(Math.abs(live.position - (live.advanced - live.firstSoundMs / 1000)) < 0.1, `the position follows the clock (${live.position.toFixed(2)} s after ${live.advanced.toFixed(2)} s)`)
  note(`${live.held} chunks held, ${live.resident} in memory at 14 s`)

  // ── 5. Step 4: three hours open and playing, and 24 timelines at once ────
  const long = await page.evaluate(async ({ HOURS, SPEED }) => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES, sources, createPlaybackScheduler, ops, slowDisk } = window.__p
    const { createResidency } = await import('/src/platform/residency.js')
    const { hotWindows } = await import('/src/audio/hotWindows.js')
    const { readRegion } = await import('/src/audio/regionAudio.js')
    const rate = 48000
    const { disk } = slowDisk()
    const store = createSourceStore({ disk })
    const prev = sources.setSourceStore(store)
    const chunkBytes = SOURCE_CHUNK_FRAMES * 8
    try {
      // Three hours of stereo as one timeline of minute-long sources, each
      // written to disk and dropped from memory as it is made.
      const minute = rate * 60
      const segs = []
      const t0 = performance.now()
      for (let m = 0; m < HOURS * 60; m++) {
        const buffer = new AudioBuffer({ length: minute, numberOfChannels: 2, sampleRate: rate })
        for (let c = 0; c < 2; c++) buffer.getChannelData(c).fill(((m % 100) + 1) / 128)
        store.put(`m${m}`, buffer)
        store.setHot([])
        await store.evict(`m${m}`)
        segs.push(ops.audioSegment({ bufferId: `m${m}`, sourceStart: 0, sourceEnd: 60 }))
      }
      const segments = ops.recalcOutputStarts(segs)
      const writeSeconds = (performance.now() - t0) / 1000
      const onDisk = store.stats.diskBytes

      // The editor's policy, windows round the playhead, with NO budget beyond
      // them: what is in memory is what has to be.
      const doc = { id: 'doc', segments, playhead: 0, selection: null, isLooping: false }
      const residency = createResidency({
        store,
        hotIds: () => hotWindows({ documents: [doc], activeDocumentId: 'doc', shapeOf: id => store.shape(id) }),
        budgetBytes: 0,
        openDisk: async () => disk,
      })
      const start = performance.now()
      const ctx = {
        get currentTime() { return (performance.now() - start) / 1000 * SPEED },
        sampleRate: rate,
        createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() {} }),
      }
      let stalls = -1 // the cold start is one
      let failed = null
      const scheduler = createPlaybackScheduler({
        context: ctx, output: {}, timerMs: 0, isHidden: () => false,
        onWaiting: (w) => { if (w) stalls++ },
        onError: (err) => { failed = String(err?.message ?? err) },
      })
      scheduler.start(segments, 0, null)
      const samples = []
      const during = [] // from the ten-minute read on
      let midRead = null
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          scheduler.pump()
          doc.playhead = scheduler.positionAt(ctx.currentTime)
          residency.refresh()
          ;(midRead ? during : samples).push(store.stats.residentBytes)
          // Half way: a reader takes ten minutes from the far end of the file.
          if (!midRead && doc.playhead > HOURS * 1800) {
            const from = performance.now()
            midRead = Promise.resolve(readRegion(segments, 600, 1200, rate, 2)).then(data => ({
              ms: performance.now() - from, frames: data[0].length, ok: Math.abs(data[0][0] - 11 / 128) < 1e-6,
            }))
          }
          if (failed || scheduler.ended() || !scheduler.running) { clearInterval(timer); resolve() }
        }, 4)
      })
      scheduler.stop()
      const read = await midRead
      await residency.settled()
      samples.sort((a, b) => a - b)
      during.sort((a, b) => a - b)
      const out = {
        hours: HOURS, duringMax: during.at(-1), duringMedian: during[during.length >> 1], chunks: store.stats.chunkCount, onDisk, writeSeconds, failed, stalls,
        median: samples[samples.length >> 1], p99: samples[Math.floor(samples.length * 0.99)], max: samples.at(-1),
        chunkBytes, read, after: store.stats.residentBytes,
      }
      for (const id of store.ids()) store.delete(id)
      await new Promise(r => setTimeout(r, 500))
      return out
    } finally {
      sources.setSourceStore(prev)
    }
  }, { HOURS: Number(process.env.PLAYBACK_CHECK_HOURS ?? 3), SPEED: 120 })
  const mb = bytes => `${(bytes / 2 ** 20).toFixed(0)} MB`
  check(!long.failed, `${long.hours} hours of stereo (${long.chunks} chunks, ${(long.onDisk / 2 ** 30).toFixed(2)} GB on disk, written in ${long.writeSeconds.toFixed(0)} s) played through on a clock running 120x`)
  check(long.max <= 12 * long.chunkBytes, `audio in memory while it played: median ${mb(long.median)}, 99th percentile ${mb(long.p99)}, most ${mb(long.max)} ` +
    `(a chunk is ${mb(long.chunkBytes)})`)
  // A whole-region read holds its region until it is done (streaming it is step 6).
  check(long.duringMax <= 70 * long.chunkBytes && long.after <= 12 * long.chunkBytes,
    `ten minutes read whole half way through: ${long.read.ms.toFixed(0)} ms, ${mb(long.duringMax)} in memory at most while it was held, ` +
    `${mb(long.duringMedian)} at the median after it, ${mb(long.after)} at the end`)
  note(`${long.stalls} stalls at 120x (a chunk plays for 91 ms on that clock)`)
  check(long.read.ok, 'the read in the middle of playback got the timeline\'s own samples')

  const many = await page.evaluate(async ({ TRACKS, SPEED }) => {
    const { createSourceStore, SOURCE_CHUNK_FRAMES, sources, createPlaybackScheduler, ops, slowDisk } = window.__p
    const rate = 48000
    const { disk } = slowDisk()
    const store = createSourceStore({ disk })
    const prev = sources.setSourceStore(store)
    const chunkBytes = SOURCE_CHUNK_FRAMES * 8
    try {
      // TRACKS timelines of five minutes each, every one on disk.
      const length = rate * 300
      const timelines = []
      for (let t = 0; t < TRACKS; t++) {
        const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate: rate })
        for (let c = 0; c < 2; c++) buffer.getChannelData(c).fill((t + 1) / 64)
        store.put(`t${t}`, buffer)
        store.setHot([])
        await store.evict(`t${t}`)
        timelines.push([ops.audioSegment({ bufferId: `t${t}`, sourceStart: 0, sourceEnd: 300, outputStart: 0 })])
      }
      store.setBudget(0) // keep nothing that is not held
      const start = performance.now()
      const ctx = {
        get currentTime() { return (performance.now() - start) / 1000 * SPEED },
        sampleRate: rate,
        createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() {} }),
      }
      let stalls = -TRACKS // each cold start is one
      const failed = []
      const schedulers = timelines.map(() => createPlaybackScheduler({
        context: ctx, output: {}, timerMs: 0, isHidden: () => false,
        onWaiting: (w) => { if (w) stalls++ },
        onError: err => failed.push(String(err?.message ?? err)),
      }))
      schedulers.forEach((s, i) => s.start(timelines[i], 0, null))
      const firstAll = await new Promise((resolve) => {
        const timer = setInterval(() => {
          if (schedulers.every(s => !s.waiting)) { clearInterval(timer); resolve(performance.now() - start) }
        }, 1)
      })
      const samples = []
      await new Promise((resolve) => {
        const timer = setInterval(async () => {
          for (const s of schedulers) s.pump()
          samples.push(store.stats.residentBytes)
          store.trim()
          if (failed.length || schedulers.every(s => s.ended() || !s.running)) { clearInterval(timer); resolve() }
        }, 4)
      })
      for (const s of schedulers) s.stop()
      samples.sort((a, b) => a - b)
      const out = {
        tracks: TRACKS, failed, stalls, firstAll, chunkBytes,
        median: samples[samples.length >> 1], max: samples.at(-1), onDisk: store.stats.diskBytes,
      }
      for (const id of store.ids()) store.delete(id)
      await new Promise(r => setTimeout(r, 500))
      return out
    } finally {
      sources.setSourceStore(prev)
    }
  }, { TRACKS: 24, SPEED: 10 })
  check(many.failed.length === 0, `${many.tracks} timelines of five minutes played together from one store, every chunk from disk, on a clock running 10x`)
  note(`all ${many.tracks} sounding ${many.firstAll.toFixed(0)} ms after Play; ${many.stalls} underruns; in memory: median ${mb(many.median)}, most ${mb(many.max)} ` +
    `(${(many.median / many.chunkBytes / many.tracks).toFixed(1)} chunks a track) of ${(many.onDisk / 2 ** 30).toFixed(2)} GB`)
  check(many.max < many.onDisk / 2, 'the store holds what the schedulers hold, not the timelines')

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
console.log('\nrolling playback checks passed')
