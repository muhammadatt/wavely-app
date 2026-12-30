/**
 * Streamed applies in a real browser (docs/disk-backed-audio-stage-2.md, step 6):
 *
 *   1. EVERY PLUGIN, STREAMED AGAINST TODAY'S RENDER. A short stereo region is
 *      applied the way the editor does it in memory (an OfflineAudioContext,
 *      or the parallel chunk render) and then streamed (the same processors
 *      in a worker, a window at a time, written to OPFS). The two results
 *      must have the same length and the same samples, to a stated difference.
 *   2. TIME AND MEMORY for a long region, both ways, for a few plugins.
 *
 *   npm run apply:check             (APPLY_CHECK_MINUTES=30 for a longer region)
 *
 * Starts `vite` on PORT unless a server already answers there. The page is
 * only where the modules load.
 */
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5247)
const URL_ = `http://localhost:${PORT}/`
const MINUTES = Number(process.env.APPLY_CHECK_MINUTES ?? 10)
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

/**
 * [label, apply function, params, how it streams, largest difference allowed in dBFS].
 * 'sequence' = one worker, in order: the same arithmetic as the offline
 * context. 'chunks' = parallel chunks with a run-in; today's render of a
 * region this long is chunked too, at other seams, so the two differ by what
 * a seam leaves (test/dsp/chunkedApply*.test.js: ≤ −144.5 dBFS). DeReverb is
 * 'sequence' in time, a channel per worker both ways (the same samples).
 */
const PLUGINS = [
  ['LA Vintage 2A', 'applyLA2ARegion', { peakReduction: 70, inputAlignDb: 6 }, 'chunks', -120],
  ['LA Classic 76', 'applyFET1176Region', { input: 60 }, 'chunks', -120],
  ['Scheps Parallel', 'applySchepsRegion', {}, 'chunks', -110],
  ['De-Esser (Classic)', 'applyDeEsserPluginRegion', { mode: 'dynamic' }, 'chunks', -120],
  ['De-Esser (Natural)', 'applyDeEsserPluginRegion', {}, 'chunks', -120],
  ['Reso Tame', 'applyResonanceRegion', {}, 'chunks', -120],
  ['PHATaSS', 'applyPhatassRegion', { tape: 4 }, 'chunks', -100],
  ['Saturation Workbench', 'applySaturationBenchRegion', {}, 'chunks', -120],
  ['VoxPressor', 'applyVoxPressorRegion', {}, 'chunks', -140],
  ['Soft Clipper', 'applySoftClipperRegion', {}, 'sequence', -140],
  ['Cambridge Inflator', 'applyInflatorRegion', {}, 'chunks', -140],
  ['Air Boost', 'applyAirBandRegion', {}, 'chunks', -140],
  ['Parametric EQ', 'applyManualEqRegion', {}, 'chunks', -140],
  ['Hi-Freq Limiter', 'applyHFLimiterRegion', { freq: 5000, threshold: -20 }, 'chunks', -140],
  ['Plosive Tamer', 'applyPlosiveRegion', {}, 'chunks', -140],
  ['Tube Saturation', 'applyVocalSatRegion', {}, 'sequence', -140],
  ['Hum Remover', 'applyHumNotchRegion', { frequencies: [60, 120, 180] }, 'chunks', -140],
  ['Room Denoise (Adaptive)', 'applyDenoiserRegion', { mode: 'adaptive' }, 'sequence', -140],
  ['DeReverb', 'applyDereverbRegion', {}, 'sequence', -140],
]
const LONG = ['LA Vintage 2A', 'De-Esser (Natural)', 'Cambridge Inflator', 'DeReverb']

const executablePath = existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const profile = mkdtempSync(join(tmpdir(), 'wavely-apply-check-profile-'))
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
const db = v => (v === null ? 'exactly' : `${v.toFixed(1)} dBFS`)

try {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)

  // A store on real OPFS, installed as the editor installs its own.
  await page.evaluate(async () => {
    const processing = await import('/src/audio/processing.js')
    const { createSourceStore } = await import('/src/platform/sourceStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const { setSourceStore } = await import('/src/audio/sources.js')
    const { setRegionStreamPolicy } = await import('/src/audio/regionStream.js')
    const { setRenderedSourceHost, discardRendered, isRenderedSource } = await import('/src/audio/renderedSource.js')
    const { audioSegment } = await import('/src/audio/operations.js')
    const disk = await openSpillStore({ sessionId: `apply-check-${Math.random().toString(36).slice(2)}` })
    const store = createSourceStore({ disk })
    setSourceStore(store)
    setRenderedSourceHost({ remove: id => store.delete(id) })
    let streaming = false
    // After each window is read, what it loaded may leave memory again: the
    // editor's residency pass does this (useEditorState.js).
    setRegionStreamPolicy({
      shouldStream: async () => streaming,
      budgetBytes: () => 2 ** 30,
      afterRead: () => { if (streaming) store.evict(store.ids()) },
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

    /** Apply one plugin. `how` 'memory' or 'stream'. Returns the result, a buffer or a rendered source. */
    async function apply(fn, params, file, start, end, how) {
      streaming = how === 'stream'
      try {
        const out = await processing[fn](file.segments, start, end, params, file.sampleRate, 2)
        return out?.buffer ?? out
      } finally {
        streaming = false
      }
    }

    /** Largest sample difference, read in pieces so neither is held twice. null = identical. */
    async function compare(buffer, rendered) {
      if (!isRenderedSource(rendered)) return { streamed: false }
      let max = 0
      let peak = 0
      const step = 1 << 20
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const a = buffer.getChannelData(c)
        for (let at = 0; at < Math.min(buffer.length, rendered.length); at += step) {
          const n = Math.min(step, buffer.length - at, rendered.length - at)
          const b = await store.read(rendered.id, c, at, n)
          for (let i = 0; i < n; i++) {
            const d = Math.abs(a[at + i] - b[i])
            if (d > max) max = d
            if (Math.abs(a[at + i]) > peak) peak = Math.abs(a[at + i])
          }
        }
      }
      return {
        streamed: true, length: rendered.length, refLength: buffer.length, channels: rendered.numberOfChannels,
        maxDb: max === 0 ? null : 20 * Math.log10(max), peakDb: 20 * Math.log10(peak), peakField: rendered.peak,
        residentChunks: store.meta(rendered.id).residentChunks,
      }
    }
    window.__a = { store, put, apply, compare, discardRendered }
  })

  // ── 1. Every plugin, streamed against today's render ──────────────────────
  note(`${SHORT_S} s of stereo at 48 kHz; the region starts 5 s in, off any block or chunk edge:`)
  await page.evaluate(s => { window.__short = window.__a.put('short', s) }, SHORT_S)
  for (const [label, fn, params, how, limit] of PLUGINS) {
    let r
    try {
      r = await page.evaluate(async ([fn, params, end]) => {
        const { apply, compare, discardRendered } = window.__a
        const start = 5.00013
        const t0 = performance.now()
        const ref = await apply(fn, params, window.__short, start, end, 'memory')
        const t1 = performance.now()
        const out = await apply(fn, params, window.__short, start, end, 'stream')
        const t2 = performance.now()
        const result = await compare(ref, out)
        if (result.streamed) discardRendered(out)
        return { ...result, memoryMs: t1 - t0, streamMs: t2 - t1 }
      }, [fn, params, SHORT_S - 2.5])
    } catch (err) {
      check(false, `${label}: ${String(err.message).split('\n')[0]}`)
      continue
    }
    if (!r.streamed) { check(false, `${label}: did not stream`); continue }
    const ok = r.length === r.refLength && r.channels === 2 && r.residentChunks === 0 && (r.maxDb === null || r.maxDb <= limit) && r.peakDb > -60
    check(ok, `${label}: streamed (${how === 'chunks' ? 'in parallel chunks where the cores allow' : 'in sequence'}) equals today's render ${db(r.maxDb)}${r.maxDb === null ? '' : ' at most'}; ${(r.memoryMs / 1000).toFixed(1)} s in memory, ${(r.streamMs / 1000).toFixed(1)} s streamed`)
    if (!ok) note(`length ${r.length} vs ${r.refLength}, ${r.channels} ch, ${r.residentChunks} chunks left in memory, result peak ${r.peakDb.toFixed(1)} dBFS, limit ${limit}`)
  }
  await page.evaluate(() => window.__a.store.delete('short'))

  // ── 2. Time and memory for a long region ──────────────────────────────────
  note(`${MINUTES} minutes of stereo at 48 kHz (${mb(MINUTES * 60 * 48000 * 8)} of samples), the whole file:`)
  await page.evaluate(s => { window.__long = window.__a.put('long', s) }, MINUTES * 60)
  await page.evaluate(() => window.__a.store.evict(['long']))
  for (const [label, fn, params] of PLUGINS.filter(p => LONG.includes(p[0]))) {
    try {
      const streamed = await watchingMemory(() => page.evaluate(async ([fn, params]) => {
        const { apply, store } = window.__a
        let most = 0
        const off = store.on('stats', (s) => { most = Math.max(most, s.residentBytes) })
        const t0 = performance.now()
        window.__out = await apply(fn, params, window.__long, 0, window.__long.duration, 'stream')
        off()
        return { ms: performance.now() - t0, most }
      }, [fn, params]))
      await page.evaluate(() => window.__a.store.evict(['long']))
      await page.evaluate(() => new Promise(r => setTimeout(r, 1500)))
      const memory = await watchingMemory(() => page.evaluate(async ([fn, params]) => {
        const { apply } = window.__a
        const t0 = performance.now()
        window.__ref = await apply(fn, params, window.__long, 0, window.__long.duration, 'memory')
        return { ms: performance.now() - t0 }
      }, [fn, params]))
      const r = await page.evaluate(async () => {
        const { compare, discardRendered, store } = window.__a
        const result = await compare(window.__ref, window.__out)
        discardRendered(window.__out)
        window.__ref = window.__out = null
        await store.evict(['long'])
        return result
      })
      await page.evaluate(() => new Promise(r => setTimeout(r, 1500)))
      const ok = r.streamed && r.length === r.refLength && (r.maxDb === null || r.maxDb <= -100)
      check(ok, `${label}: streamed in ${(streamed.result.ms / 1000).toFixed(1)} s, browser memory up ${mb(streamed.peakRise)} at most (the store held ${mb(streamed.result.most)}); in memory ${(memory.result.ms / 1000).toFixed(1)} s, up ${mb(memory.peakRise)}; the two differ by ${db(r.maxDb)}${r.maxDb === null ? '' : ' at most'}`)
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
console.log('\nstreamed applies agree with the in-memory renders')
