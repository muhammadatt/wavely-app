/**
 * Streamed import in a real browser (docs/disk-backed-audio-stage-2.md, step 5):
 *
 *   1. EVERY FORMAT AGAINST decodeAudioData. Short files made by ffmpeg (WAV
 *      16 / 24 / float, AIFF, FLAC, MP3, M4A; mono and stereo; 22.05 to 96
 *      kHz) are decoded both ways at two context rates. The streamed result
 *      must have decodeAudioData's length (to a few frames) and its samples
 *      (to a stated difference), at the same position.
 *   2. TIME AND MEMORY for a long file per format, both ways: the streamed
 *      import writes its chunks to a real store on OPFS as the editor does.
 *
 *   npm run import:check            (IMPORT_CHECK_MINUTES=60 for a longer file;
 *                                    IMPORT_CHECK_ONLY=timing skips part 1,
 *                                    IMPORT_CHECK_FORMATS=m4a,mp3 times only those)
 *
 * Needs ffmpeg on the PATH to make the files. Starts `vite` on PORT unless a
 * server already answers there. The page is only where the modules load.
 */
import { chromium } from 'playwright'
import { spawn, spawnSync, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5246)
const URL_ = `http://localhost:${PORT}/`
const MINUTES = Number(process.env.IMPORT_CHECK_MINUTES ?? 20)
const TIMING_ONLY = process.env.IMPORT_CHECK_ONLY === 'timing'
const FORMATS = process.env.IMPORT_CHECK_FORMATS?.split(',').map(f => f.trim()) ?? ['wav 16-bit', 'wav 24-bit', 'aiff 24-bit', 'flac 16-bit', 'mp3', 'm4a']

if (spawnSync('ffmpeg', ['-version']).status !== 0) {
  console.error('import:check needs ffmpeg on the PATH to make its test files')
  process.exit(1)
}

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

// ── The files ───────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'wavely-import-check-'))
const ff = (...args) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args])
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}: ${r.stderr}`)
}
/** A voice-like test signal: a tone and pink noise, the right side phased. */
function source(name, seconds, rate, channels) {
  const mix = `[0][1]amix=inputs=2:normalize=0,volume=0.8${channels === 2 ? ',asplit[a][b];[b]aphaser[c];[a][c]amerge=inputs=2' : ''}`
  ff('-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}:sample_rate=${rate}`,
    '-f', 'lavfi', '-i', `anoisesrc=d=${seconds}:c=pink:r=${rate}:a=0.3:seed=5`,
    '-filter_complex', mix, '-c:a', 'pcm_s24le', join(dir, name))
  return join(dir, name)
}
const ENCODINGS = {
  'wav 16-bit': ['wav', ['-c:a', 'pcm_s16le']],
  'wav 24-bit': ['wav', ['-c:a', 'pcm_s24le']],
  'wav float': ['wav', ['-c:a', 'pcm_f32le']],
  'aiff 24-bit': ['aiff', ['-c:a', 'pcm_s24be']],
  'flac 16-bit': ['flac', ['-c:a', 'flac', '-sample_fmt', 's16']],
  'flac 24-bit': ['flac', ['-c:a', 'flac', '-sample_fmt', 's32']],
  mp3: ['mp3', ['-c:a', 'libmp3lame', '-b:a', '192k']],
  'mp3, no Xing header': ['mp3', ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0']],
  m4a: ['m4a', ['-c:a', 'aac', '-b:a', '160k']],
}
let made = 0
function encode(src, label) {
  const [ext, args] = ENCODINGS[label]
  const out = join(dir, `f${made++}.${ext}`)
  ff('-i', src, ...args, out)
  return out
}

const short = []
for (const [rate, channels] of TIMING_ONLY ? [] : [[44100, 2], [48000, 2], [44100, 1], [96000, 2], [22050, 1]]) {
  const src = source(`s-${rate}-${channels}.wav`, 6, rate, channels)
  for (const label of Object.keys(ENCODINGS)) {
    // LAME takes 96 kHz down itself; that is then a different file.
    if (rate === 96000 && label.startsWith('mp3')) continue
    short.push({ label, rate, channels, path: encode(src, label) })
  }
}
const longSrc = source('long.wav', MINUTES * 60, 44100, 2)
const long = FORMATS.map(label => ({ label, path: encode(longSrc, label) }))

// ── The browser ─────────────────────────────────────────────────────────────
const executablePath = existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const profile = mkdtempSync(join(tmpdir(), 'wavely-import-check-profile-'))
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
  try { return { result: await run(), rise: 0, get peakRise() { return peak - before } } } finally { clearInterval(timer) }
}

try {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)
  await page.evaluate(async () => {
    const { fileReader } = await import('/src/audio/import/byteReader.js')
    const stream = await import('/src/audio/import/streamImport.js')
    const { createSourceStore, SOURCE_CHUNK_FRAMES } = await import('/src/platform/sourceStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const { importStreamed } = await import('/src/audio/import/importFile.js')
    window.__i = { fileReader, stream, createSourceStore, SOURCE_CHUNK_FRAMES, openSpillStore, importStreamed }
  })
  const input = await page.evaluateHandle(() => {
    const el = document.createElement('input')
    el.type = 'file'
    document.body.append(el)
    return el
  })

  // ── 1. Every format against decodeAudioData ───────────────────────────────
  const worst = {}
  for (const file of short) {
    await input.setInputFiles(file.path)
    const rows = await page.evaluate(async (el) => {
      const { fileReader, stream } = window.__i
      const file = el.files[0]
      const out = []
      for (const rate of [44100, 48000]) {
        const ctx = new OfflineAudioContext(1, 1, rate)
        let ref
        try { ref = await ctx.decodeAudioData(await file.arrayBuffer()) } catch { out.push({ rate, undecodable: true }); continue }
        const head = new Uint8Array(await file.slice(0, 16).arrayBuffer())
        const kind = stream.streamKind(file.name, head)
        const decoder = await stream.openStream(fileReader(file), kind)
        const chunks = []
        const result = await stream.importChunks(decoder, {
          targetRate: rate, chunkFrames: 1 << 16, onChunk: c => { chunks.push(c.channels) },
        })
        const got = Array.from({ length: result.channels }, (_, c) => {
          const d = new Float32Array(result.length)
          let at = 0
          for (const ch of chunks) { d.set(ch[c], at); at += ch[c].length }
          return d
        })
        // The difference where both have samples, and the shift that fits best.
        const a = ref.getChannelData(0)
        const b = got[0]
        const n = Math.min(a.length, b.length)
        const diffAt = (lag) => {
          let sum = 0
          let max = 0
          let count = 0
          for (let i = 2000; i < n - 2000; i++) {
            const d = a[i] - b[i + lag]
            sum += d * d
            if (Math.abs(d) > max) max = Math.abs(d)
            count++
          }
          return { rms: Math.sqrt(sum / count), max }
        }
        let best = 0
        let bestRms = Infinity
        for (let lag = -1500; lag <= 1500; lag++) {
          const { rms } = diffAt(lag)
          if (rms < bestRms) { bestRms = rms; best = lag }
        }
        const here = diffAt(0)
        let peak = 0
        for (let c = 0; c < ref.numberOfChannels; c++) for (const v of ref.getChannelData(c)) if (Math.abs(v) > peak) peak = Math.abs(v)
        // The peak cache against the samples it was built from.
        let peaksOk = result.peaks.channels.length === result.channels
        for (let c = 0; c < result.channels && peaksOk; c++) {
          const p = result.peaks.channels[c]
          if (p.length !== Math.ceil(result.length / 256) * 2) peaksOk = false
          for (let k = 0; k < p.length / 2 && peaksOk; k += 97) {
            let lo = 1
            let hi = -1
            for (let i = k * 256; i < Math.min(result.length, (k + 1) * 256); i++) { if (got[c][i] < lo) lo = got[c][i]; if (got[c][i] > hi) hi = got[c][i] }
            if (p[k * 2] !== lo || p[k * 2 + 1] !== hi) peaksOk = false
          }
        }
        out.push({
          rate, kind, refLength: ref.length, length: result.length, refChannels: ref.numberOfChannels, channels: result.channels,
          lag: best, rmsDb: 20 * Math.log10(here.rms / peak + 1e-12), maxDb: 20 * Math.log10(here.max / peak + 1e-12), peaksOk,
        })
      }
      return out
    }, input)
    for (const r of rows) {
      // Not a file this browser opens at all: nothing to compare with.
      if (r.undecodable) { note(`decodeAudioData does not decode ${file.label} at ${file.rate} Hz, ${file.channels} ch`); continue }
      const same = file.rate === r.rate
      const lossless = !/mp3|m4a/.test(file.label)
      const key = `${file.label}${same ? '' : ', resampled'}`
      const w = worst[key] ??= { n: 0, rms: -Infinity, max: -Infinity, lengthOff: 0, lag: 0, bad: [] }
      w.n++
      w.rms = Math.max(w.rms, r.rmsDb)
      w.max = Math.max(w.max, r.maxDb)
      w.lengthOff = Math.abs(r.length - r.refLength) > Math.abs(w.lengthOff) ? r.length - r.refLength : w.lengthOff
      w.lag = Math.abs(r.lag) > Math.abs(w.lag) ? r.lag : w.lag
      // At the file's own rate: the very samples, lossy formats included (the
      // browser's own decoder does the work in both paths), 16-bit files too:
      // Chrome scales positive 16-bit samples by 1/32767 and negative ones by
      // 1/32768, and so do we (pcmStream.js). Resampled, the two differ by
      // the browser's resampler: same length, same position.
      const limit = !same ? -25 : lossless ? -140 : -120
      const ok = r.channels === r.refChannels && Math.abs(r.length - r.refLength) <= 2 && r.lag === 0 && r.maxDb <= limit && r.peaksOk
      if (!ok) w.bad.push(`${file.rate} Hz ${file.channels} ch at ${r.rate}: length ${r.length} vs ${r.refLength}, ${r.channels} vs ${r.refChannels} ch, best lag ${r.lag}, max ${r.maxDb.toFixed(1)} dB, rms ${r.rmsDb.toFixed(1)} dB${r.peaksOk ? '' : ', PEAKS WRONG'}`)
    }
  }
  for (const [key, w] of Object.entries(worst)) {
    check(w.bad.length === 0, `${key}: ${w.n} decodes match decodeAudioData (largest difference ${w.max.toFixed(1)} dB re peak, ${w.rms.toFixed(1)} dB rms; length ${w.lengthOff >= 0 ? '+' : ''}${w.lengthOff} frames at most; lag ${w.lag})`)
    for (const b of w.bad) note(b)
  }

  // ── 2. Time and memory for a long file ────────────────────────────────────
  note(`${MINUTES} minutes of stereo at 44.1 kHz, opened at 48 kHz (so both paths resample):`)
  for (const file of long) {
    const sizeMb = statSync(file.path).size / 2 ** 20
    await input.setInputFiles(file.path)
    const old = await watchingMemory(() => page.evaluate(async (el) => {
      const t0 = performance.now()
      const ctx = new OfflineAudioContext(1, 1, 48000)
      let ref
      try {
        ref = await ctx.decodeAudioData(await el.files[0].arrayBuffer())
      } catch {
        return { undecodable: true }
      }
      // What the editor then does with it: cut into chunks in a store.
      const { createSourceStore } = window.__i
      const store = createSourceStore({})
      store.put('ref', ref)
      const out = { ms: performance.now() - t0, length: ref.length, channels: ref.numberOfChannels, first: ref.getChannelData(0).slice(48000, 48100) }
      store.delete('ref')
      return { ...out, first: [...out.first] }
    }, input))
    await page.evaluate(() => new Promise(r => setTimeout(r, 1500)))
    const streamed = await watchingMemory(() => page.evaluate(async ([el, targetRate]) => {
      const { createSourceStore, openSpillStore, importStreamed } = window.__i
      const disk = await openSpillStore({ sessionId: `import-check-${Math.random().toString(36).slice(2)}` })
      const store = createSourceStore({ disk })
      const t0 = performance.now()
      let peakResident = 0
      const off = store.on('stats', (s) => { peakResident = Math.max(peakResident, s.residentBytes) })
      const result = await importStreamed(el.files[0], { store, id: 'streamed', targetRate })
      const ms = performance.now() - t0
      off()
      const first = result.ok ? await store.read('streamed', 0, 48000, 100) : new Float32Array(100)
      const out = {
        ms, ok: result.ok, reason: result.reason ?? null, threads: result.resampleThreads ?? 0, length: result.length, channels: result.channels,
        peakResident, onDisk: store.stats.diskBytes, residentAfter: store.stats.residentBytes, first: [...first],
        peaks: result.peaks ? result.peaks.channels[0].length / 2 : 0,
      }
      store.delete('streamed')
      await new Promise(r => setTimeout(r, 500))
      return out
    }, [input, 48000]))
    // And at the file's own rate, where nothing is resampled: the time only.
    const sameRateMs = await page.evaluate(async (el) => {
      const { createSourceStore, openSpillStore, importStreamed } = window.__i
      const disk = await openSpillStore({ sessionId: `import-check-${Math.random().toString(36).slice(2)}` })
      const store = createSourceStore({ disk })
      const t0 = performance.now()
      const result = await importStreamed(el.files[0], { store, id: 'same', targetRate: 44100 })
      const ms = performance.now() - t0
      if (result.ok) store.delete('same')
      await new Promise(r => setTimeout(r, 500))
      return result.ok ? ms : null
    }, input)
    // And with the resampling on one thread, as it was: the time only.
    const oneThreadMs = await page.evaluate(async (el) => {
      const { createSourceStore, openSpillStore, importStreamed } = window.__i
      const disk = await openSpillStore({ sessionId: `import-check-${Math.random().toString(36).slice(2)}` })
      const store = createSourceStore({ disk })
      const t0 = performance.now()
      const result = await importStreamed(el.files[0], { store, id: 'one', targetRate: 48000, resampleThreads: 1 })
      const ms = performance.now() - t0
      if (result.ok) store.delete('one')
      await new Promise(r => setTimeout(r, 500))
      return result.ok && result.resampleThreads === 1 ? ms : null
    }, input)
    check(streamed.result.threads >= 2 && oneThreadMs !== null,
      `${file.label}: resampled on ${streamed.result.threads} workers (${(streamed.result.ms / 1000).toFixed(1)} s; ${oneThreadMs === null ? '?' : (oneThreadMs / 1000).toFixed(1)} s on the import worker alone)`)
    const o = old.result
    const s = streamed.result
    const mb = b => `${(b / 2 ** 20).toFixed(0)} MB`
    const sameRate = sameRateMs === null ? '' : ` (${(sameRateMs / 1000).toFixed(1)} s opened at 44.1 kHz, nothing resampled)`
    if (o.undecodable) {
      check(s.ok && s.peaks === Math.ceil(s.length / 256),
        `${file.label} (${sizeMb.toFixed(0)} MB file): streamed in ${(s.ms / 1000).toFixed(1)} s${sameRate}; decodeAudioData does not decode it in this browser`)
      note(`  browser memory rose by at most ${mb(streamed.peakRise)}; the store held ${mb(s.peakResident)} at most, ${mb(s.onDisk)} on disk`)
      continue
    }
    const decodedMb = o.length * o.channels * 4 / 2 ** 20
    let diff = 0
    for (let i = 0; i < 100; i++) diff = Math.max(diff, Math.abs(o.first[i] - (s.first?.[i] ?? 9)))
    check(s.ok && Math.abs(s.length - o.length) <= 2 && s.channels === o.channels && diff < 0.01 && s.peaks === Math.ceil(s.length / 256),
      `${file.label} (${sizeMb.toFixed(0)} MB file, ${decodedMb.toFixed(0)} MB decoded): streamed in ${(s.ms / 1000).toFixed(1)} s, ` +
      `decodeAudioData ${(o.ms / 1000).toFixed(1)} s${sameRate}${s.ok ? '' : ` — NOT STREAMED: ${s.reason}`}`)
    note(`  browser memory rose by at most ${mb(streamed.peakRise)} streamed, ${mb(old.peakRise)} with decodeAudioData; ` +
      `the store held ${mb(s.peakResident)} at most, ${mb(s.residentAfter)} afterwards, ${mb(s.onDisk)} on disk`)
    check(s.peakResident <= 8 * (1 << 19) * 2 * 4, `${file.label}: never more than a few chunks in memory while it was imported`)
  }

  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`)
} finally {
  await context.close()
  rmSync(profile, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
  server?.kill()
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nstreamed import checks passed')
