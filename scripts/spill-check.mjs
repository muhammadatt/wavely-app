/**
 * The buffer store's disk in a real browser: real OPFS, the real worker, real
 * AudioBuffers (design: docs/disk-backed-audio.md). The same rules are tested
 * against a stand-in file system in test/ui/bufferStoreDisk.test.js; this
 * checks the browser behaves as the stand-in assumes.
 *
 *   1. persist, evict, read cold, load back: the samples are identical;
 *   2. a disk copy removed behind the store's back is reported as lost;
 *   3. a second tab leaves an open tab's audio alone, and a tab opened after
 *      one has closed clears what it left;
 *   4. with --long: 30 minutes and one hour of stereo audio through the same
 *      path, timed.
 *
 *   npm run spill:check [-- --long]
 *
 * Starts `vite` on PORT unless a server already answers there. Nothing in the
 * editor uses the disk yet; the page is only where the modules are loaded.
 */
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.PORT ?? 5243)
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

const executablePath = existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
// A profile on disk, not Playwright's default private-window context: there
// OPFS is held in memory and a file stops growing at about 1 GB, which is
// neither what a user's browser does nor what this is here to time.
const profile = mkdtempSync(join(tmpdir(), 'wavely-spill-check-'))
const context = await chromium.launchPersistentContext(profile, executablePath ? { executablePath } : {})
const browser = { close: async () => { await context.close(); rmSync(profile, { recursive: true, force: true }) } }
const errors = []

/** A tab with its own spill store and buffer store, kept on `window.__spill`. */
async function openTab(sessionId) {
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(URL_)
  const opened = await page.evaluate(async (sessionId) => {
    const { createBufferStore } = await import('/src/platform/bufferStore.js')
    const { openSpillStore } = await import('/src/platform/spillStore.js')
    const disk = await openSpillStore({ sessionId })
    if (!disk) return false
    const { quota = 0, usage = 0 } = await navigator.storage.estimate()
    const store = createBufferStore({ disk })
    const events = []
    for (const name of ['evicted', 'loaded', 'lost']) store.on(name, e => events.push(`${name}:${e.id}`))
    window.__spill = { store, disk, events, kept: new Map() }
    return { quota, usage }
  }, sessionId)
  return { page, opened }
}

/** The spill directories on disk: { sessionId: { fileName: bytes } }. */
const onDisk = page => page.evaluate(async () => {
  const out = {}
  let root
  try { root = await (await navigator.storage.getDirectory()).getDirectoryHandle('wavely-spill') } catch { return out }
  for await (const [name, dir] of root.entries()) {
    out[name] = {}
    for await (const [file, handle] of dir.entries()) out[name][file] = (await handle.getFile()).size
  }
  return out
})

try {
  // ── 1. Round trip ─────────────────────────────────────────────────────────
  const a = await openTab('check-a')
  check(!!a.opened, `the spill store opens (OPFS, Web Locks and a worker are there; quota ${a.opened ? (a.opened.quota / 1e9).toFixed(1) : '?'} GB)`)
  if (!a.opened) throw new Error('no spill store in this browser')

  const trip = await a.page.evaluate(async () => {
    const { store, events, kept } = window.__spill
    // 60 s stereo at 48 kHz: 11.5 MB a channel, so each channel is written
    // and read back as two chunks.
    const length = 48000 * 60
    const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate: 48000 })
    let x = 12345
    for (let c = 0; c < 2; c++) {
      const d = buffer.getChannelData(c)
      for (let i = 0; i < length; i++) { x = (x * 1664525 + 1013904223) >>> 0; d[i] = x / 2 ** 31 - 1 }
    }
    kept.set('a', [buffer.getChannelData(0).slice(), buffer.getChannelData(1).slice()])
    const same = (p, q) => p.length === q.length && p.every((v, i) => v === q[i])

    store.put('a', buffer)
    const persisted = await store.persist('a')
    const stillThere = store.resident('a') === buffer
    const evicted = await store.evict('a')
    const stand = store.resident('a')
    let refused = false
    try { stand.getChannelData(0) } catch (err) { refused = err.name === 'EvictedBufferError' }

    const want = kept.get('a')
    const coldReads =
      same(await store.read('a', 0, 0, 1000), want[0].subarray(0, 1000)) &&
      same(await store.read('a', 1, length - 500, 500), want[1].subarray(length - 500)) &&
      same(await store.read('a', 1, 0, 64), want[1].subarray(0, 64)) &&
      same(await store.read('a', 0, length - 64, 64), want[0].subarray(length - 64))
    const residentAfterReads = store.meta('a').resident

    await store.ensureResident('a')
    const back = store.resident('a')
    return {
      persisted, stillThere, evicted, refused, coldReads, residentAfterReads,
      isAudioBuffer: back instanceof AudioBuffer,
      identical: same(back.getChannelData(0), want[0]) && same(back.getChannelData(1), want[1]),
      rate: back.sampleRate,
      events: events.slice(),
      stats: { ...store.stats },
    }
  })
  check(trip.persisted && trip.stillThere, 'persist writes the disk copy and keeps the buffer in memory')
  check(trip.evicted.join() === 'a' && trip.refused, 'evict leaves a placeholder that refuses samples')
  check(trip.coldReads && trip.residentAfterReads === false, 'ranges read from disk match the original, and nothing is loaded for them')
  check(trip.isAudioBuffer && trip.identical && trip.rate === 48000, 'the loaded AudioBuffer is sample-identical to what was evicted')
  check(trip.events.join() === 'evicted:a,loaded:a', `events: ${trip.events.join()}`)
  const bytes = 48000 * 60 * 2 * 4
  check(trip.stats.residentBytes === bytes && trip.stats.diskBytes === bytes && trip.stats.diskState === 'ok',
    `counters: ${JSON.stringify(trip.stats)}`)
  const files = await onDisk(a.page)
  check(files['check-a']?.['a.f32'] === bytes, `the file is ${bytes} bytes of float32, no header (${JSON.stringify(files)})`)

  // ── 2. A lost disk copy ───────────────────────────────────────────────────
  const lost = await a.page.evaluate(async () => {
    const { store, disk, events } = window.__spill
    store.put('gone', new AudioBuffer({ length: 4800, numberOfChannels: 1, sampleRate: 48000 }))
    await store.evict('gone')
    await disk.remove('gone')
    const names = []
    for (const run of [() => store.ensureResident('gone'), () => store.read('gone', 0, 0, 10)]) {
      try { await run(); names.push('resolved') } catch (err) { names.push(err.name) }
    }
    const out = { names, lost: store.meta('gone').lost, events: events.filter(e => e.endsWith(':gone')) }
    store.delete('gone')
    return out
  })
  check(lost.names.join() === 'BufferLostError,BufferLostError' && lost.lost && lost.events.join() === 'evicted:gone,lost:gone',
    `a disk copy that disappears is reported as lost (${JSON.stringify(lost)})`)

  // ── 3. Other tabs ─────────────────────────────────────────────────────────
  const b = await openTab('check-b')
  await b.page.evaluate(async () => {
    const { store } = window.__spill
    store.put('b', new AudioBuffer({ length: 1000, numberOfChannels: 1, sampleRate: 48000 }))
    await store.evict('b')
  })
  let dirs = await onDisk(b.page)
  check(!!dirs['check-a']?.['a.f32'] && !!dirs['check-b']?.['b.f32'], 'a second tab leaves the first tab\'s audio alone')
  const stillReads = await a.page.evaluate(async () => {
    const { store, kept } = window.__spill
    await store.evict('a')
    const got = await store.read('a', 1, 100, 50)
    return got.every((v, i) => v === kept.get('a')[1][100 + i])
  })
  check(stillReads, 'the first tab still reads its audio after the second opened')

  await a.page.close()
  // The browser drops a closed tab's lock; give it a moment.
  await b.page.waitForTimeout(500)
  const c = await openTab('check-c')
  dirs = await onDisk(c.page)
  check(!dirs['check-a'] && !!dirs['check-b']?.['b.f32'] && !!dirs['check-c'],
    `a tab opened after one closed clears what it left, and only that (${Object.keys(dirs).join(', ')})`)

  const deleted = await b.page.evaluate(async () => {
    const { store } = window.__spill
    store.delete('b')
    await new Promise(r => setTimeout(r, 300))
    return { ...store.stats }
  })
  dirs = await onDisk(c.page)
  check(deleted.count === 0 && deleted.diskBytes === 0 && !dirs['check-b']?.['b.f32'], 'delete removes the disk copy')

  // ── 4. Long audio, timed ──────────────────────────────────────────────────
  if (LONG) {
    for (const minutes of [30, 60]) {
      const t = await c.page.evaluate(async (minutes) => {
        const { store } = window.__spill
        const length = 48000 * 60 * minutes
        const buffer = new AudioBuffer({ length, numberOfChannels: 2, sampleRate: 48000 })
        // A ramp with a marker every second: cheap to make, and any chunk
        // written or read at the wrong place would show.
        for (let c = 0; c < 2; c++) {
          const d = buffer.getChannelData(c)
          for (let i = 0; i < length; i += 48000) d.fill((c ? -1 : 1) * (i / length), i, i + 48000)
        }
        const id = `long-${minutes}`
        store.put(id, buffer)
        const t0 = performance.now()
        const gone = await store.evict(id)
        const t1 = performance.now()
        await store.ensureResident(id)
        const t2 = performance.now()
        const back = store.resident(id)
        let ok = gone.length === 1 && back.length === length
        for (let c = 0; c < 2 && ok; c++) {
          const d = back.getChannelData(c)
          for (let i = 0; i < length && ok; i += 48000) {
            const want = Math.fround((c ? -1 : 1) * (i / length))
            ok = d[i] === want && d[i + 47999] === want
          }
        }
        const t3 = performance.now()
        const part = await store.read(id, 1, length - 48000 * 10, 48000)
        // Read from memory here; evict again and time a one-second read from disk.
        await store.evict(id)
        const t4 = performance.now()
        const cold = await store.read(id, 1, length - 48000 * 10, 48000)
        const t5 = performance.now()
        ok = ok && cold.every((v, i) => v === part[i])
        store.delete(id)
        await new Promise(r => setTimeout(r, 500))
        return { ok, mb: Math.round(length * 8 / 1e6), write: t1 - t0, load: t2 - t1, coldSecond: t5 - t4, diskState: store.stats.diskState, why: store.lastDiskError && `${store.lastDiskError.name}: ${store.lastDiskError.message}` }
      }, minutes)
      check(t.ok && t.diskState === 'ok',
        `${minutes} min stereo (${t.mb} MB): written in ${(t.write / 1000).toFixed(1)} s, loaded in ${(t.load / 1000).toFixed(1)} s, ` +
        `one second read from disk in ${t.coldSecond.toFixed(0)} ms` + (t.why ? ` — ${t.why}` : ''))
    }
  }

  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`)
} finally {
  await browser.close()
  server?.kill()
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nbuffer store disk checks passed')
