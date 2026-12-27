/**
 * Open every plugin panel — and the files panel — in a real browser, and fail
 * on any console error.
 *
 *   npm run smoke
 *
 * ⚠ THIS EXISTS BECAUSE `npm test` CANNOT SEE THIS CLASS OF BUG AND NEITHER CAN
 * `vite build`. A composable that references an identifier it never declares
 * compiles cleanly and throws a ReferenceError on the panel's first render —
 * for every user, every time. It has now shipped twice from the same cause: a
 * scripted edit that applied to one file and silently missed the sibling it was
 * meant to match. `test/ui/componentBindings.test.js` catches the template→script
 * shape of this by reading source; nothing catches the script→module-scope shape,
 * because the composables' import chain reaches `?worker&url` specifiers that
 * only Vite resolves, so they cannot be imported under node.
 *
 * The only instrument that sees it is a browser. This is that instrument, run
 * the way `npm run scorecard:real` and `npm run reso:real` are — outside the
 * unit suite, because it needs a dev server and a browser.
 *
 * ⚠ IT ASSERTS "OPENED", NOT JUST "NO ERROR". A panel whose command-palette
 * entry has been renamed silently fails to open and then reports clean, which is
 * how the first run of this missed OptoSmooth entirely — its registry label is
 * "Opto Comp" (now "LA Vintage 2A"). A miss is a failure.
 *
 * The audio is generated here rather than read from data/corpus/, which is
 * gitignored: this checks that panels render, not what they sound like.
 */
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.env.SMOKE_PORT ?? 5199)
const URL_ = `http://localhost:${PORT}/`

/** Command-palette search terms. These are the REGISTRY labels, not our names. */
const PANELS = [
  'LA Vintage 2A', 'LA Classic 76', 'Soft Clipper', 'Scheps Parallel',
  'Reso Soothe', 'EQ', 'Air Boost', 'Satin De-Esser', 'Hi-Freq Limiter', 'PHATaSS', 'Saturation Bench', 'Cambridge Inflator', 'Tube Sat',
  'Loudness Normalize', 'Auto Leveler', 'Plosive Tamer', 'VoxClear AI Noise Reduction', 'SoftRoom Denoiser', 'DeReverb', 'VoxPressor',
  // Rail panels, checked through the data-rail-panel hook ContextPanel tags
  // the detail level with. They are here because a rail panel can throw at
  // module scope exactly as a window can, and nothing else in the suite
  // renders a component at all.
  { name: 'Mix Paste', rail: 'mix-paste' },
  { name: 'Markers', rail: 'markers' },
  { name: 'Beat Slicer', rail: 'beat-slicer' },
  { name: 'Remove Silences', rail: 'remove-silences' },
]

function writeProbeWav(path) {
  const sr = 44100, n = sr * 6, b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8)
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const env = (0.5 + 0.5 * Math.sin(2 * Math.PI * 3.7 * t)) ** 2
    const k = i % sr
    const transient = k < 200 ? 0.8 * Math.exp(-k / 40) : 0
    const v = 0.25 * env * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 3000 * t)) + transient
    b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), 44 + i * 2)
  }
  writeFileSync(path, b)
}

/** A 3 s mono 16-bit AIFF at 22.05 kHz (so it is also converted to the editor's rate). */
function writeProbeAiff(path) {
  const sr = 22050, n = sr * 3, b = Buffer.alloc(54 + n * 2)
  b.write('FORM', 0); b.writeUInt32BE(46 + n * 2, 4); b.write('AIFF', 8)
  b.write('COMM', 12); b.writeUInt32BE(18, 16); b.writeUInt16BE(1, 20); b.writeUInt32BE(n, 22); b.writeUInt16BE(16, 26)
  // The rate as an 80-bit extended float: exponent, then the mantissa's top 32 bits.
  b.writeUInt16BE(16383 + 14, 28); b.writeUInt32BE(sr * 2 ** 17, 30); b.writeUInt32BE(0, 34)
  b.write('SSND', 38); b.writeUInt32BE(8 + n * 2, 42); b.writeUInt32BE(0, 46); b.writeUInt32BE(0, 50)
  for (let i = 0; i < n; i++) b.writeInt16BE(Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * 440 * i / sr)), 54 + i * 2)
  writeFileSync(path, b)
}

async function waitForServer(ms = 40000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try { if ((await fetch(URL_)).ok) return true } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 400))
  }
  return false
}

const wav = join(tmpdir(), 'wavely-panel-smoke.wav')
writeProbeWav(wav)
// A second file, for the per-file chain step.
const wav2 = join(tmpdir(), 'second-take.wav')
writeProbeWav(wav2)
const aiff = join(tmpdir(), 'wavely-panel-smoke.aiff')
writeProbeAiff(aiff)

let server = null
if (!(await waitForServer(1000))) {
  // ⚠ VITE ITSELF, NOT `npx vite`: kill() reaches only the process spawned,
  // and npx's child outlived it — so the server stayed up on this port, the
  // next run found it "already running" and tested whatever stale modules it
  // held, reporting failures the working tree did not have.
  server = spawn(process.execPath,
    [fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)), '--port', String(PORT), '--strictPort'],
    { stdio: 'ignore' })
  if (!(await waitForServer())) { console.error('dev server did not start'); process.exit(1) }
}

/**
 * ⚠ HONOURS AN EXPLICIT BROWSER PATH. Environments that pre-install Chromium
 * outside Playwright's own cache (CI images, this repo's remote sandbox) have a
 * working browser that `chromium.launch()` refuses to find, and the error it
 * gives — "run npx playwright install" — points at the wrong problem.
 */
const executablePath = process.env.SMOKE_CHROMIUM
  ?? (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined)
const browser = await chromium.launch(executablePath ? { executablePath } : {})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
// Opening goes through showOpenFilePicker where the browser has it, and
// Playwright raises no 'filechooser' for that picker. Hide it so the app falls
// back to the <input type="file"> path, which Playwright can drive.
await page.addInitScript(() => { window.showOpenFilePicker = undefined })
// Sources are stored in chunks of 2^19 frames (11 s), longer than the clips
// used here, so every pass would run on one-chunk sources. The dev build takes
// a chunk length from localStorage: 4,099 frames (a prime, on no block grid)
// puts a chunk join every 85 ms of every file, under every render, edit and
// playback this script drives. SMOKE_CHUNK_FRAMES=0 runs the real length.
const CHUNK_FRAMES = process.env.SMOKE_CHUNK_FRAMES ?? '4099'
const setChunkFrames = (frames) => { if (Number(frames) > 0) localStorage.setItem('wavely:chunk-frames', frames) }
await page.addInitScript(setChunkFrames, CHUNK_FRAMES)
const errors = []
page.on('pageerror', e => errors.push(`PAGEERROR ${e.message}`))
/**
 * ⚠ SOME VUE WARNINGS ARE FAILURES, AND THIS RAN GREEN OVER ONE. A stray
 * `<SavePen />` — a component tag nothing imports — sat inside a live button
 * and shipped: Vue reports an unresolvable component with `console.warn`, not
 * `error`, so nothing here saw it, and `test/ui/componentBindings.test.js` is
 * blind to it too (it reads identifiers in template EXPRESSIONS, and a bare tag
 * is not one). Copilot caught it on review, which is not a gate.
 *
 * Only the warnings that mean "this template is wrong" are promoted; Vue's
 * chattier advice is left alone, because a gate that fires on everything gets
 * switched off.
 */
const FATAL_WARNINGS = /Failed to resolve component|Invalid VNode type|is not a valid prop name|was accessed during render but is not defined/
page.on('console', m => {
  const text = m.text().slice(0, 200)
  if (m.type() === 'error') errors.push(`CONSOLE ${text}`)
  else if (m.type() === 'warning' && FATAL_WARNINGS.test(text)) errors.push(`WARNING ${text}`)
})

let failures = 0
try {
  await page.goto(URL_, { waitUntil: 'networkidle' })

  /**
   * ⚠ CHECK THE BOOT BEFORE TOUCHING THE UI, or a module that throws at load
   * reports as a 30 s timeout waiting for a file chooser that was never going to
   * appear. Measured: a re-export without a matching local import threw
   * `ReferenceError: SCHEPS_LATENCY_SAMPLES is not defined` at module scope, the
   * app never rendered, and the only output was `waitForEvent: Timeout` — which
   * points at the harness rather than the bug. The error was already in
   * `errors`; nothing looked at it until far too late.
   */
  /**
   * ⚠ PAGEERRORS ONLY, NOT EVERY CONSOLE ERROR, and the first cut of this check
   * got that wrong and failed a healthy app. A dev server being spawned and
   * killed between runs leaves transient `net::ERR_CONNECTION_RESET` console
   * entries that say nothing about whether the code loaded. An UNCAUGHT
   * EXCEPTION is the signal this gate exists for — that is what a module
   * throwing at load produces, and it cannot be ambient.
   *
   * The per-panel checks below still count every console error, because there
   * they are scoped to one panel opening rather than to whatever the page did
   * while starting.
   */
  const bootFailures = errors.filter(e => e.startsWith('PAGEERROR'))
  if (bootFailures.length) {
    console.error('the app failed to boot:')
    for (const e of bootFailures) console.error(`  ${e}`)
    await browser.close()
    if (server) server.kill()
    process.exit(1)
  }

  const chooser = page.waitForEvent('filechooser')
  await page.getByText('Choose audio files').click()
  await (await chooser).setFiles(wav)
  await page.waitForTimeout(4000)
  await page.getByText('Select All', { exact: false }).first().click()
  await page.waitForTimeout(600)

  for (const entry of PANELS) {
    // A bare name is a floating window; { name, rail } is a rail panel. Most
    // are windows, so the common case stays a plain string.
    const { name, rail } = typeof entry === 'string' ? { name: entry, rail: null } : entry
    const before = errors.length
    await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
    await page.keyboard.type(name); await page.waitForTimeout(450)
    await page.keyboard.press('Enter'); await page.waitForTimeout(rail ? 1200 : 3000)
    const opened = rail
      ? await page.evaluate(id => !!document.querySelector(`[data-rail-panel="${id}"]`), rail)
      : await page.evaluate(() => !!document.querySelector('.win-frame'))
    // The preset browser sits on the window's axis (FloatingWindow's header
    // grid + balanceHeader): null where the window has none.
    const offCentre = await page.evaluate(() => {
      const f = document.querySelector('.win-frame'), p = f?.querySelector('.win-presets-m')
      if (!p) return null
      const fb = f.getBoundingClientRect(), pb = p.getBoundingClientRect()
      return Math.round(pb.left + pb.width / 2 - (fb.left + fb.width / 2))
    })
    const centred = offCentre == null || Math.abs(offCentre) <= 1
    const fresh = errors.slice(before)
    const ok = opened && centred && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(16)} ${opened ? '' : 'did not open (renamed in the registry?) '}${centred ? '' : `presets ${offCentre} px off centre `}${fresh.join(' | ')}`)
    await page.keyboard.press('Escape'); await page.waitForTimeout(400)
  }

  /**
   * The plugin chain, checked for what it DOES: opening plugins adds nothing
   * to it; a plugin outside the chain opens alone and the chain counts as a
   * plugin; a plugin IN the chain still opens alone as its solo copy; the Add picker is the way in and its plugins open beside the chain
   * with no Apply of their own; the arrows reorder; Apply commits every live
   * slot in order as one edit and bypasses them afterwards.
   */
  {
    const before = errors.length
    const openOp = async (name) => {
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type(name); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(2000)
    }
    const frames = () => page.locator('.win-frame').count()
    const chainWin = page.locator('.win-frame').filter({ hasText: 'EFFECT CHAIN' })
    const rowNames = () => chainWin.locator('.pc-name').allInnerTexts()
    const addFromPicker = async (label) => {
      await chainWin.getByRole('button', { name: 'Add effect', exact: true }).dispatchEvent('click'); await page.waitForTimeout(300)
      await page.keyboard.type(label); await page.waitForTimeout(250)
      await page.keyboard.press('Enter'); await page.waitForTimeout(2000)
    }

    // A plugin outside the chain opens alone, and the chain counts as a plugin.
    await openOp('Inflator')
    await openOp('Air Boost')
    const soloWindows = await frames()
    await openOp('Effect Chain')
    const chainReplaced = (await frames()) === 1 && (await chainWin.count()) === 1
    // Every panel opened above — none of them joined the chain.
    const kept = (await rowNames()).length

    // The picker is the way in; its plugins open beside the chain.
    await addFromPicker('Inflator')
    await addFromPicker('Air Boost')
    const groupWindows = await frames()
    const inflatorWin = page.locator('.win-frame').filter({ has: page.locator('.win-chain-badge[data-chain-slot="1"]') })
    const memberApplyOff = await inflatorWin.locator('.win-apply').isDisabled().catch(() => false)

    // A plugin outside the chain bypasses it (it must preview what its own
    // Apply writes), and the chain STAYS bypassed when it closes: only the
    // user turns it back on, from the chain window's master switch.
    const chainBadge = () => page.locator('.chain-count').innerText().catch(() => '')
    const liveBefore = await chainBadge()
    await openOp('LA Vintage 2A')
    const pausedBadge = await chainBadge()
    await page.keyboard.press('Escape'); await page.waitForTimeout(400)
    const closedBadge = await chainBadge()
    const masterOn = async () => {
      await chainWin.locator('.win-pill-m').first().dispatchEvent('click'); await page.waitForTimeout(300)
    }
    await openOp('Effect Chain')
    await masterOn()
    const resumedBadge = await chainBadge()
    const pauseOk = liveBefore === 'ACTIVE' && pausedBadge === 'BYPASSED' && closedBadge === 'BYPASSED'
      && resumedBadge === 'ACTIVE'

    // A plugin that is ALSO in the chain still opens on its own: its solo copy,
    // alone, with a live Apply and no chain badge — the chain suspended
    // underneath and its slot untouched.
    await openOp('Inflator')
    const soloCopyAlone = (await frames()) === 1
      && (await page.locator('.win-frame .win-chain-badge').count()) === 0
      && !(await page.locator('.win-frame .win-apply').isDisabled())
      && (await chainBadge()) === 'BYPASSED'
    await page.keyboard.press('Escape'); await page.waitForTimeout(400)
    await openOp('Effect Chain')
    const slotKept = (await rowNames()).join(',') === 'Cambridge Inflator,AirBoost' && (await chainBadge()) === 'BYPASSED'
    await masterOn()

    const order1 = await rowNames()
    await chainWin.getByRole('button', { name: 'Move Cambridge Inflator later' }).dispatchEvent('click')
    await page.waitForTimeout(300)
    const order2 = await rowNames()

    await chainWin.locator('.win-apply').dispatchEvent('click')
    const toast = await page.getByText('Chain applied — AirBoost → Cambridge Inflator').waitFor({ timeout: 20000 })
      .then(() => true, () => false)
    await page.waitForTimeout(500)
    // The whole chain is bypassed; each slot keeps its own ON.
    const pills = await chainWin.locator('.pc-row .m-pill-text').allInnerTexts()
    const masterPill = await chainWin.locator('.win-pill-m').first().getAttribute('aria-pressed')
    const bypassedAfter = pills.length === 2 && pills.every(t => t === 'ON') && masterPill === 'false'
      && (await page.locator('.chain-count').innerText()) === 'BYPASSED'
      && await chainWin.locator('.win-apply').isDisabled()

    // A plugin can take more than one slot; the slots are numbered, and a
    // removed one's number is the next to be handed out again.
    await addFromPicker('Inflator')
    const twice = (await rowNames()).join(',')
    await chainWin.getByRole('button', { name: 'Remove Cambridge Inflator 1 from the chain' }).dispatchEvent('click')
    await page.waitForTimeout(300)
    const afterRemove = (await rowNames()).join(',')
    await addFromPicker('Inflator')
    const readded = (await rowNames()).join(',')
    const repeatsOk = twice === 'AirBoost,Cambridge Inflator 1,Cambridge Inflator 2' && afterRemove === 'AirBoost,Cambridge Inflator'
      && readded === 'AirBoost,Cambridge Inflator 2,Cambridge Inflator 1'

    // A plugin outside the chain takes the whole chain group off the screen.
    await openOp('LA Vintage 2A')
    const soloAfterGroup = await frames()
    await openOp('Effect Chain')
    await chainWin.getByRole('button', { name: 'Clear' }).dispatchEvent('click'); await page.waitForTimeout(300)
    await page.keyboard.press('Escape'); await page.waitForTimeout(400)

    const fresh = errors.slice(before)
    const ok = soloWindows === 1 && chainReplaced && kept === 0 && groupWindows === 3 && memberApplyOff
      && order1.join(',') === 'Cambridge Inflator,AirBoost' && order2.join(',') === 'AirBoost,Cambridge Inflator'
      && toast && bypassedAfter && soloAfterGroup === 1 && pauseOk && soloCopyAlone && slotKept && repeatsOk
      && fresh.length === 0
    if (!ok) failures++
    const why = [
      soloWindows === 1 ? '' : `${soloWindows} solo plugin windows open at once; `,
      chainReplaced ? '' : 'opening the chain did not replace the open plugin; ',
      kept === 0 ? '' : `opening panels put ${kept} plugin(s) in the chain; `,
      groupWindows === 3 ? '' : `chain + 2 plugins should be 3 windows, got ${groupWindows}; `,
      memberApplyOff ? '' : 'a plugin in the chain still has a live Apply; ',
      order1.join(',') === 'Cambridge Inflator,AirBoost' ? '' : `picker did not append in order (${order1.join(',')}); `,
      order2.join(',') === 'AirBoost,Cambridge Inflator' ? '' : `move did not reorder (${order2.join(',')}); `,
      toast ? '' : 'Apply did not report the chain in order; ',
      bypassedAfter ? '' : `apply should bypass the chain and keep the slots on (slots ${pills.join(',')}, chain ON=${masterPill}); `,
      soloAfterGroup === 1 ? '' : `a solo plugin left ${soloAfterGroup} windows open; `,
      pauseOk ? '' : `chain should bypass for a solo plugin, stay bypassed after it closes and come back on its switch (${liveBefore} → ${pausedBadge} → ${closedBadge} → ${resumedBadge}); `,
      soloCopyAlone ? '' : 'a plugin in the chain did not open on its own with its own Apply; ',
      slotKept ? '' : 'opening the solo copy disturbed the chain slot; ',
      repeatsOk ? '' : `repeat slots misnumbered (${twice} / ${afterRemove} / ${readded}); `,
    ].join('')
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Plugin chain'.padEnd(16)} ${why}${fresh.join(' | ')}`)
  }

  /**
   * Spectral Denoise in the chain learns its noise from what the slots ahead of
   * it produce (usePluginChain's renderUpstream), keeps that profile frozen,
   * and says so when the slots ahead change (upstreamSignature) — through a
   * slot's ON / BYPASS and through its settings alike; in ADAPTIVE it tracks
   * and is never out of date. Needs live chain nodes.
   */
  {
    const before = errors.length
    const openOp = async (name) => {
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type(name); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
    }
    const chainWin = page.locator('.win-frame').filter({ hasText: 'EFFECT CHAIN' })
    const dnWin = page.locator('.win-frame').filter({ hasText: 'ROOM' })
    const addFromPicker = async (label) => {
      await chainWin.getByRole('button', { name: 'Add effect', exact: true }).dispatchEvent('click'); await page.waitForTimeout(300)
      await page.keyboard.type(label); await page.waitForTimeout(250)
      await page.keyboard.press('Enter'); await page.waitForTimeout(2000)
    }
    // The status line's details live in its tooltip (one sentence on the face).
    const status = async () => ((await dnWin.locator('.dn-status-text').first().getAttribute('title').catch(() => '')) || '').trim()
    const learned = async () => {
      for (let i = 0; i < 60; i++) {
        const t = await status()
        if (t && !/Learning/.test(t)) return t
        await page.waitForTimeout(500)
      }
      return await status()
    }
    let heard = '', stale = '', back = '', knob = '', adaptive = ''
    try {
      await openOp('Effect Chain')
      await addFromPicker('Air Boost')
      await addFromPicker('SoftRoom Denoiser')
      heard = await learned()
      const lamp = chainWin.locator('.pc-row').first().locator('button').filter({ hasText: /ON|BYPASS/ }).first()
      await lamp.dispatchEvent('click'); await page.waitForTimeout(400)
      stale = await status()
      await lamp.dispatchEvent('click'); await page.waitForTimeout(400)
      back = await status()
      await chainWin.locator('.pc-name').first().dispatchEvent('click'); await page.waitForTimeout(1200)
      const air = page.locator('.win-frame').filter({ hasText: /AIR/ })
        .filter({ hasNotText: 'EFFECT CHAIN' }).filter({ hasNotText: 'ROOM DENOISE' })
      await air.locator('[role="slider"]').first().focus()
      await page.keyboard.press('ArrowUp'); await page.waitForTimeout(400)
      knob = await status()
      await dnWin.getByRole('radio', { name: 'Adaptive' }).dispatchEvent('click'); await page.waitForTimeout(300)
      await lamp.dispatchEvent('click'); await page.waitForTimeout(400)
      adaptive = await status()
      await lamp.dispatchEvent('click'); await page.waitForTimeout(300)
      await openOp('Effect Chain')
      await chainWin.getByRole('button', { name: 'Clear' }).dispatchEvent('click'); await page.waitForTimeout(300)
      await page.keyboard.press('Escape'); await page.waitForTimeout(400)
    } catch (err) {
      errors.push(`threw: ${err.message.split('\n')[0]}`)
    }
    const fresh = errors.slice(before)
    const ok = /after AirBoost/.test(heard) && /changed/.test(stale) && /after AirBoost/.test(back)
      && /changed/.test(knob) && /Following/.test(adaptive) && fresh.length === 0
    if (!ok) failures++
    const why = [
      /after AirBoost/.test(heard) ? '' : `did not learn through the slot ahead ("${heard}"); `,
      /changed/.test(stale) ? '' : `bypassing the slot ahead did not mark the profile out of date ("${stale}"); `,
      /after AirBoost/.test(back) ? '' : `turning it back on did not clear that ("${back}"); `,
      /changed/.test(knob) ? '' : `a knob ahead did not mark it out of date ("${knob}"); `,
      /Following/.test(adaptive) ? '' : `ADAPTIVE should track, not go out of date ("${adaptive}"); `,
    ].join('')
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Denoise in chain'.padEnd(16)} ${why}${fresh.join(' | ')}`)
  }

  /**
   * Each file keeps its own Plugin Chain (perFilePluginSettings.js; owner,
   * November 2026). A second file opened with nothing saved INHERITS the rack;
   * rebuilt there, it must not change the first file's, and each comes back on
   * its own tab — including after the second file is closed. Needs live audio
   * nodes, which is why it is here and not in the node suite.
   */
  {
    const before = errors.length
    const openOp = async (name) => {
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type(name); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
    }
    const chainWin = page.locator('.win-frame').filter({ hasText: 'EFFECT CHAIN' })
    const rack = async () => { await openOp('Effect Chain'); return chainWin.locator('.pc-name').allInnerTexts() }
    const toTab = async (prefix) => {
      await page.locator(`[role="tab"][title^="${prefix}"]`).first().click(); await page.waitForTimeout(1200)
    }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

    const addSlot = async (label) => {
      await chainWin.getByRole('button', { name: 'Add effect', exact: true }).dispatchEvent('click'); await page.waitForTimeout(300)
      await page.keyboard.type(label); await page.waitForTimeout(250)
      await page.keyboard.press('Enter'); await page.waitForTimeout(2000)
    }
    // The first file's rack: Inflator, then Air Boost — whatever the step
    // before left in it is cleared first.
    for (const name of await rack()) {
      await chainWin.getByRole('button', { name: new RegExp(`^Remove ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).first().dispatchEvent('click')
      await page.waitForTimeout(300)
    }
    await rack()
    await addSlot('Inflator')
    await addSlot('Air Boost')
    const rackA = await rack()
    // Close the slot windows: the file picker button sits under them.
    for (let i = 0; i < 4; i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(200) }
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Add audio files' }).click()
    await (await chooser).setFiles(wav2)
    await page.waitForTimeout(3500)
    const inherited = await rack()

    // Rebuild the second file's rack: the first slot out.
    await chainWin.getByRole('button', { name: /^Remove .* from the chain$/ }).first().dispatchEvent('click')
    await page.waitForTimeout(400)
    const rackB = await rack()

    await toTab('wavely-panel-smoke'); const backA = await rack()
    await toTab('second-take'); const backB = await rack()
    await page.locator('[aria-label^="Close second-take"]').first().dispatchEvent('click'); await page.waitForTimeout(1500)
    const afterClose = await rack()
    // Leave no window over the rail for the steps after this one.
    for (let i = 0; i < 4; i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(200) }

    const fresh = errors.slice(before)
    const ok = rackA.length === 2 && same(inherited, rackA) && same(rackB, rackA.slice(1))
      && same(backA, rackA) && same(backB, rackB) && same(afterClose, rackA) && fresh.length === 0
    if (!ok) failures++
    const why = ok ? '' : `racks A ${JSON.stringify(rackA)} · B inherited ${JSON.stringify(inherited)} · B rebuilt ${JSON.stringify(rackB)} · back on A ${JSON.stringify(backA)} · back on B ${JSON.stringify(backB)} · after closing B ${JSON.stringify(afterClose)}; `
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Per-file chain'.padEnd(16)} ${why}${fresh.join(' | ')}`)
  }

  /**
   * The files panel, which is not a plugin window and so is not in PANELS.
   *
   * ⚠ THIS CHECKS WHAT EACH CONTROL DOES, NOT ONLY THAT THE PANEL RENDERS, and
   * that is the whole reason it is here. Its three shipped bugs were all
   * behavioural and all invisible to a render check: the dismiss ✕ closed the
   * *file* instead of the panel, double-click-to-rename lost a fight with the
   * row's own click handler and never opened an input, and Escape out of a
   * rename dismissed the panel along with it.
   *
   * ⚠ NOTHING HERE KEYS OFF A SELECTOR THAT ONLY THE FIXED PANEL HAS. The first
   * cut located the panel by the `role="dialog"` added in the same change, so
   * against the broken panel it reported "did not open" and never reached a
   * single behavioural assertion — it passed for the wrong reason and would have
   * kept passing through a regression of all three bugs. Everything below is
   * found by what both versions render (the search box, the file's own name) or
   * counted before it is clicked, so each line fails on its own.
   */
  {
    const before = errors.length
    // Present in every version of this panel, so "open" means open.
    const search = page.locator('input[placeholder="Search open files…"]')
    const isOpen = () => search.isVisible().catch(() => false)
    const renameInput = page.locator('input[aria-label="File name"]')
    // The panel's first file row. Scoped by the waveform thumbnail, which only
    // this panel's rows render — the tab strip and the top bar carry buttons
    // with the same names, and an unscoped locator finds those instead.
    const panelRow = () => page.locator('.group').filter({ has: page.locator('canvas') }).first()
    const visible = async loc => (await loc.count()) > 0 && await loc.first().isVisible().catch(() => false)

    await page.keyboard.press('Control+p'); await page.waitForTimeout(500)
    const opened = await isOpen()

    // Double-click the name. The row's own click handler used to fire first and
    // dismiss the panel, so the rename input never mounted.
    let dblclickOk = false
    if (opened) {
      // Scoped by the waveform thumbnail: the tab strip behind the overlay
      // renders an element carrying the same filename in its title, and an
      // unscoped locator picks that one and then waits 30 s for the overlay to
      // stop intercepting the click.
      //
      // ⚠ MATCHED ON THE TITLE, NOT THE TAG. This read `div[title*=…]` and went
      // red when the name became a <span> — the rename it was checking still
      // worked. The row's own element shape is not part of the contract.
      await panelRow().locator(`[title*="${'wavely-panel-smoke'}"]`)
        .first().dblclick().catch(() => {})
      await page.waitForTimeout(350)
      dblclickOk = await visible(renameInput) && await isOpen()
      if (dblclickOk) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
    }

    // Escape out of a rename must close the input and leave the panel standing.
    let escapeOk = false
    if (await isOpen()) {
      const pencil = panelRow().locator('[aria-label^="Rename "]')
      if (await pencil.count()) {
        await pencil.first().click(); await page.waitForTimeout(300)
        const editing = await visible(renameInput)
        await page.keyboard.press('Escape'); await page.waitForTimeout(300)
        escapeOk = editing && !(await visible(renameInput)) && await isOpen()
      }
    }

    // The row click ticks the file for export, the way the export dialog's rows
    // do — and every per-file control has to survive sitting inside that click
    // target. The pencil stands in for all of them: it is the one that can be
    // driven here without opening a file picker, and they all carry the same
    // @click.stop.
    let tickOk = false
    if (await isOpen()) {
      const row = panelRow()
      const box = row.locator('[aria-label^="Select "]').first()
      const ticked = async () => (await box.getAttribute('aria-pressed')) === 'true'
      await row.locator('canvas').first().click(); await page.waitForTimeout(250)
      const onAfterRowClick = await ticked()
      await row.locator('[aria-label^="Rename "]').first().click(); await page.waitForTimeout(250)
      const stillOnAfterRename = await ticked() && await visible(renameInput)
      await page.keyboard.press('Escape'); await page.waitForTimeout(250)
      await row.locator('canvas').first().click(); await page.waitForTimeout(250)
      tickOk = onAfterRowClick && stillOnAfterRename && !(await ticked())
    }

    // Go to, Save, Save As and the per-file Close are each a button of its own.
    //
    // ⚠ FOUND BY ACCESSIBLE NAME, NOT BY VISIBLE TEXT. These were text buttons
    // and are now lucide icons; the labels moved into aria-label and title and
    // the actions did not change, so the check follows the name rather than
    // going red over an icon swap. An unnamed icon button IS a failure here —
    // that is the thing worth holding.
    //
    // ⚠ SCOPED TO THE ROW, and that is not tidiness. Unscoped, every one of
    // these matched something else on the page — the top bar's own Save
    // (text "Save"), its Save As dropdown (aria-label "Save As"), the tab
    // strip's per-tab ✕ (`Close <name>`) — so the check passed with the panel's
    // buttons deleted. Mutation-tested: removing the Save button's aria-label
    // reported ok until this was scoped.
    const actionsOk = await isOpen() && await (async () => {
      const row = panelRow()
      return await visible(row.locator('[aria-label^="Switch to "]'))
        && await visible(row.locator('[aria-label^="Save "]:not([aria-label$="as a new file"])'))
        && await visible(row.locator('[aria-label$="as a new file"]'))
        && await visible(row.locator('[aria-label^="Close "]'))
    })()

    // The dismiss ✕ closes the PANEL. The file it was listing stays open —
    // reopening and finding it still counted is the assertion that matters.
    let dismissOk = false
    if (await isOpen()) {
      const dismiss = page.locator('[aria-label="Close files panel"]')
      if (await dismiss.count()) {
        await dismiss.first().click(); await page.waitForTimeout(400)
        const gone = !(await isOpen())
        await page.keyboard.press('Control+p'); await page.waitForTimeout(500)
        // "1/1" is the search row's match count, rendered by every version.
        dismissOk = gone && await visible(page.getByText('1/1'))
      }
    }
    // Export runs HERE, not in the export dialog. The panel used to hand its
    // ticked set over and open that dialog, so the assertion that matters is a
    // file actually arriving from a click in this panel.
    let exportOk = false
    if (await isOpen()) {
      const row = panelRow()
      await row.locator('canvas').first().click(); await page.waitForTimeout(250)
      const download = page.waitForEvent('download', { timeout: 15000 }).catch(() => null)
      // Scoped to the panel: other surfaces may carry an Export label, and an
      // unscoped locator is a strict-mode violation rather than a miss.
      await page.getByRole('dialog', { name: 'Files' })
        .getByRole('button', { name: 'Export' }).click()
      const got = await download
      await page.waitForTimeout(500)
      // A single ticked file downloads as itself, not as a zip — and the panel
      // dismisses once the bytes are handed over.
      exportOk = !!got && got.suggestedFilename().endsWith('.wav') && !(await isOpen())
    }

    if (await isOpen()) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }

    const fresh = errors.slice(before)
    const ok = opened && dblclickOk && escapeOk && tickOk && actionsOk && dismissOk
      && exportOk && fresh.length === 0
    if (!ok) failures++
    const why = [
      opened ? '' : 'did not open; ',
      dblclickOk ? '' : 'double-click on the name did not start a rename; ',
      escapeOk ? '' : 'Escape out of a rename misbehaved; ',
      tickOk ? '' : 'row click did not tick the file, or a per-file button ticked it; ',
      actionsOk ? '' : 'per-file Go to / Save / Save As / Close missing or unnamed; ',
      dismissOk ? '' : 'dismiss ✕ did not close the panel and leave the file open; ',
      exportOk ? '' : 'Export from the files panel did not deliver a file; ',
    ].join('')
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Files panel'.padEnd(16)} ${why}${fresh.join(' | ')}`)
  }

  /**
   * Fade (a rail view, so no window opens): a fade in and a fade out applied
   * across the whole file, each reporting itself, and the panel offering no
   * crossfade and no length control (the selection is the fade's length).
   */
  {
    const before = errors.length
    const applyFade = async (type) => {
      await page.getByText('Select All', { exact: false }).first().click(); await page.waitForTimeout(300)
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type('Fade'); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(800)
      await page.getByRole('button', { name: type, exact: true }).click()
      await page.getByRole('button', { name: 'Apply Fade' }).click()
      // The toast is brief, so poll for it rather than sample once.
      const seen = []
      for (let i = 0; i < 15; i++) {
        await page.waitForTimeout(100)
        seen.push(await page.evaluate(() => document.body.innerText))
      }
      return seen.join('\n')
    }
    const inOk = /Fade in applied \(6\.00 s/.test(await applyFade('Fade In'))
    const outOk = /Fade out applied \(6\.00 s/.test(await applyFade('Fade Out'))
    // Scoped to the panel that holds Apply Fade: the transport has a range input of its own.
    const panel = page.locator('div:has(> * button:text-is("Fade In"))').filter({ has: page.getByRole('button', { name: 'Apply Fade' }) }).last()
    const noExtras = (await panel.count()) > 0
      && (await panel.getByRole('button', { name: 'Crossfade', exact: true }).count()) === 0
      && (await panel.locator('input[type=range]').count()) === 0
    const fresh = errors.slice(before)
    const ok = inOk && outOk && noExtras && fresh.length === 0
    if (!ok) failures++
    const why = [
      inOk ? '' : 'Fade In did not report a 6 s apply; ',
      outOk ? '' : 'Fade Out did not report a 6 s apply; ',
      noExtras ? '' : 'the panel still offers a crossfade or a length slider; ',
    ].join('')
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Fade'.padEnd(16)} ${why}${fresh.join(' | ')}`)
    await page.keyboard.press('Escape'); await page.waitForTimeout(300)
  }

  /**
   * COLD BUFFERS (docs/disk-backed-audio.md, steps 3 to 5). The editor moves
   * another file's audio out of memory only when memory runs short, which a
   * smoke file never causes, so the dev hook forces it: everything the
   * residency policy calls cold goes to disk — here the first file, now in the
   * background, with its undo steps. Segments name their audio by id, so its
   * timeline is untouched. Then the editor is driven on the second file. ANY
   * read of that audio's samples throws EvictedBufferError, which lands in `errors`:
   * that is code touching background audio without loading or pinning it.
   * Then the first file's tab is clicked: its audio must load and the switch
   * follow, and it must play as if nothing had happened. Its older undo steps
   * and the clipboard that is not the current one stay on disk until asked
   * for (step 5): undoing to the first step and pasting that clipboard must
   * load them.
   */
  {
    const before = errors.length
    const why = []
    const hook = fn => page.evaluate(fn)
    const key = async (k, wait = 500) => { await page.keyboard.press(k); await page.waitForTimeout(wait) }
    // Take the focus out of whatever the last step left it in.
    await page.evaluate(() => document.activeElement?.blur?.()); await page.waitForTimeout(300)
    // A clipboard from the first file: its buffer must stay in memory.
    await key('Control+a'); await key('Control+c')
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Add audio files' }).click()
    await (await chooser).setFiles(wav2)
    await page.waitForTimeout(3500)

    let out = null
    try { out = await hook(() => window.__wavelyBuffers.evictCold()) } catch (err) { why.push(`evicting failed: ${err.message.slice(0, 160)}; `) }
    if (out) {
      if (out.evicted.length < 2) why.push(`only ${out.evicted.length} buffer(s) left memory (expected the first file's undo steps); `)
      if (out.coldInUse !== out.evicted.length) why.push(`${out.evicted.length} evicted but ${out.coldInUse} of them still named by a segment; `)
      // The first file's audio, all of it on disk now. (The active file keeps
      // the chunks round its playhead; playing it below loads the rest.)
      const active = new Set(await hook(() => window.__wavelyBuffers.activeIds()))
      const background = out.evicted.filter(id => !active.has(id))
      if (!background.length) why.push('none of the first file\'s audio left memory; ')

      // The second file, with the first one cold behind it.
      await key('Space', 700); await key('Space')
      await key('Control+a'); await key('Control+c')
      await key('End'); await key('Control+v', 900)
      await key('Control+z', 700); await key('Control+Shift+z', 700)
      await key('Control+p', 1000); await key('Escape')
      await page.locator('[role="tab"][title^="wavely-panel-smoke"]').first().hover(); await page.waitForTimeout(400)
      // Autosave writes 1.5 s after an edit.
      await page.waitForTimeout(2500)
      const cold = new Set(await hook(() => window.__wavelyBuffers.coldInUse()))
      const back = background.filter(id => !cold.has(id)).length
      if (back) why.push(`${back} of the first file's buffer(s) came back unasked; `)

      // The first file itself: clicking its tab switches at once (a segment
      // holds no audio), and playing it loads what it plays from disk.
      const firstTab = page.locator('[role="tab"][title*="wavely-panel-smoke"]').first()
      await firstTab.click(); await page.waitForTimeout(1500)
      if ((await firstTab.getAttribute('aria-selected')) !== 'true') why.push('clicking the cold file\'s tab did not switch to it; ')
      await key('Space', 700); await key('Space')

      // Undo all the way down: every step is a pointer change, whatever of its
      // audio is on disk, and playing the result must read real audio.
      const enabled = name => page.locator(`button[aria-label="${name}"]`).first().isEnabled()
      let undone = 0
      for (; undone < 40 && await enabled('Undo'); undone++) await key('Control+z', 450)
      if (await enabled('Undo')) why.push('Undo never reached the first step; ')
      if (undone < 2) why.push(`only ${undone} undo step(s) on the first file; `)
      await key('Space', 700); await key('Space')
      for (let i = 0; i < 40 && await enabled('Redo'); i++) await key('Control+Shift+z', 450)
      if (await enabled('Redo')) why.push('Redo never reached the last step; ')
      await key('Space', 700); await key('Space')

      // With nearly all of this file on disk (only the chunks round its
      // playhead and selection stay): an apply over the whole file reads it
      // through, and a plugin's preview measures the whole file.
      await hook(() => window.__wavelyBuffers.evictCold())
      await key('Control+a')
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type('Reverse'); await page.waitForTimeout(450)
      await page.keyboard.press('Enter')
      let reversed = false
      for (let i = 0; i < 60 && !reversed; i++) {
        await page.waitForTimeout(100)
        reversed = /Reversed/.test(await page.evaluate(() => document.body.innerText))
      }
      if (!reversed) why.push('Reverse over a file whose audio was on disk did not finish; ')
      await key('Space', 700); await key('Space')
      await key('Control+z', 700)
      await hook(() => window.__wavelyBuffers.evictCold())
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type('LA Vintage 2A'); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(1500)
      const preview = page.locator('.win-frame').getByRole('button', { name: /^Preview/ }).first()
      if (!(await preview.count())) why.push('no Preview button in the compressor window; ')
      else {
        await preview.click(); await page.waitForTimeout(2500)
        await preview.click(); await page.waitForTimeout(400)
      }
      await page.keyboard.press('Escape'); await page.waitForTimeout(500)

      // A clipboard that is not the current one may be on disk too: choose the
      // older one, force the other out, then paste the one that left.
      await page.keyboard.press('Control+k'); await page.waitForTimeout(250)
      await page.keyboard.type('Clipboards'); await page.waitForTimeout(450)
      await page.keyboard.press('Enter'); await page.waitForTimeout(800)
      const cards = page.locator('.cb-card')
      if ((await cards.count()) < 2) why.push('the Clipboards panel did not list two clipboards; ')
      else {
        await cards.nth(1).locator('.cb-pick').click(); await page.waitForTimeout(600)
        const again = await hook(() => window.__wavelyBuffers.evictCold())
        if (!(again.evictedBytes > 0)) why.push('no audio left memory with another clipboard chosen; ')
        await cards.nth(0).getByRole('button', { name: 'Paste', exact: true }).click()
        let pasted = false
        for (let i = 0; i < 30 && !pasted; i++) {
          await page.waitForTimeout(100)
          pasted = /Pasted at playhead/.test(await page.evaluate(() => document.body.innerText))
        }
        if (!pasted) why.push('pasting a clipboard whose audio was on disk did not paste; ')
        await key('Space', 700); await key('Space')
        await key('Control+z', 700)
      }
      await page.keyboard.press('Escape'); await page.waitForTimeout(300)
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Cold buffers'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }

  /**
   * A PHONE, held sideways, driven by touch. The desktop pass above never
   * touches the screen, and every touch path in the editor is wiring a unit
   * test cannot see: pointer capture on the waveform, the long-press timer,
   * the ghost click it must swallow, and FloatingWindow turning into a sheet.
   * Measured before these existed: a drag on the waveform selected nothing,
   * and lifting a long press ran the menu item under the finger.
   */
  {
    const before = errors.length
    const phone = await browser.newContext({
      viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2,
    })
    const pp = await phone.newPage()
    await pp.addInitScript(setChunkFrames, CHUNK_FRAMES)
    // The DESKTOP layout on a phone: a touch phone now opens the mobile shell
    // (checked below), and this pass keeps covering what "Use desktop layout"
    // leaves a phone user with.
    await pp.addInitScript(() => {
      window.showOpenFilePicker = undefined
      localStorage.setItem('wavely:layout', 'desktop')
    })
    pp.on('pageerror', e => errors.push(`PAGEERROR (phone) ${e.message}`))
    const why = []
    try {
      await pp.goto(URL_, { waitUntil: 'networkidle' })
      const chooserP = pp.waitForEvent('filechooser')
      await pp.getByText('Choose audio files').click()
      await (await chooserP).setFiles(wav)
      await pp.waitForTimeout(3000)

      const cdp = await phone.newCDPSession(pp)
      const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })),
      })
      const box = await pp.locator('canvas.waveform-canvas').boundingBox()
      const y = box.y + box.height / 2
      const at = f => box.x + box.width * f
      const onCanvas = await pp.evaluate(([x, yy]) =>
        document.elementFromPoint(x, yy)?.classList.contains('waveform-canvas'), [at(0.5), y])
      if (!onCanvas) why.push('something covers the waveform on a phone; ')

      // One-finger drag selects.
      await touch('touchStart', [[at(0.2), y]])
      for (let f = 0.25; f <= 0.5; f += 0.05) { await touch('touchMove', [[at(f), y]]); await pp.waitForTimeout(16) }
      await touch('touchEnd', [])
      await pp.waitForTimeout(200)
      const selected = await pp.locator('.selection-bar').innerText()
      if (!/\d:\d\d\.\d\d[\s\S]*→[\s\S]*\d:\d\d\.\d\d/.test(selected)) why.push('a touch drag did not select; ')

      // The edge margin and the inward grab (audio/viewGutter.js,
      // TOUCH_EDGE_INNER_GRAB_PX): fitted, the file is drawn inside the canvas
      // rather than to its edge, and a finger 30 px INSIDE the selection's end
      // takes the end (the start must not move) without jumping it.
      const selTimes = async () => {
        const t = (await pp.locator('.selection-bar').innerText()).match(/(\d+):(\d\d\.\d+)/g) ?? []
        return t.slice(0, 2).map(v => { const [m, sec] = v.split(':'); return Number(m) * 60 + Number(sec) })
      }
      const [s0, e0] = await selTimes()
      const endX = at(0.5)
      await touch('touchStart', [[endX - 30, y]])
      for (let k = 1; k <= 6; k++) { await touch('touchMove', [[endX - 30 + k * 5, y]]); await pp.waitForTimeout(16) }
      await touch('touchEnd', [])
      await pp.waitForTimeout(200)
      const [s1, e1] = await selTimes()
      if (!(Math.abs(s1 - s0) < 0.011 && e1 > e0)) why.push(`a touch 30 px inside the selection's end did not take the end (${s0}–${e0} → ${s1}–${e1}); `)
      const tickGap = await pp.evaluate(() => {
        // The leftmost column with waveform fill should sit ~44 px in.
        const c = document.querySelector('canvas.waveform-canvas')
        const ctx = c.getContext('2d'); const dpr = devicePixelRatio
        const row = ctx.getImageData(0, Math.floor(c.height / 2), c.width, 1).data
        for (let i = 0; i < c.width; i++) if (row[i * 4 + 1] > 150) return i / dpr
        return -1
      })
      if (!(tickGap >= 40 && tickGap <= 50)) why.push(`fitted, the waveform starts ${tickGap} px from the canvas edge, not ~44; `)

      // A drag from the screen's side that the OS takes as Back (pointercancel,
      // then popstate): the selection is put back and the Back does nothing.
      const before2 = await pp.locator('.selection-bar').innerText()
      await touch('touchStart', [[box.x + box.width - 6, y]])
      for (let k = 1; k <= 4; k++) { await touch('touchMove', [[box.x + box.width - 6 - k * 15, y]]); await pp.waitForTimeout(16) }
      await touch('touchCancel', [])
      await pp.waitForTimeout(100)
      await pp.evaluate(() => history.back())
      await pp.waitForTimeout(400)
      if ((await pp.locator('.selection-bar').innerText()) !== before2) why.push('a cancelled edge drag left its selection behind; ')
      if (await pp.getByText('Go back again').count()) why.push('a cancelled edge drag armed "go back again"; ')

      // Two-finger pinch zooms in: the scrollbar thumb appears once the whole
      // file no longer fits, and the selection survives the second finger.
      await touch('touchStart', [[at(0.45), y], [at(0.55), y]])
      for (let k = 1; k <= 10; k++) {
        await touch('touchMove', [[at(0.45 - k * 0.02), y], [at(0.55 + k * 0.02), y]])
        await pp.waitForTimeout(16)
      }
      await touch('touchEnd', [])
      await pp.waitForTimeout(200)
      if (!(await pp.locator('.wf-thumb').count())) why.push('a pinch did not zoom; ')
      if ((await pp.locator('.selection-bar').innerText()) !== before2) why.push('a pinch changed the selection; ')

      // Long press opens the menu, and lifting must not run what is under the finger.
      // Checked as "did a click reach the menu at all", not "is the menu still
      // open": the item under the finger may be disabled, and a click on that
      // closes nothing — which let this pass with the guard removed. Counted on
      // `document`, beneath the window-level listener that swallows it.
      const menu = pp.locator('[role=menu][aria-label="Waveform actions"]')
      await pp.evaluate(() => {
        window.__menuClicks = 0
        document.addEventListener('click', e => { if (e.target.closest?.('[role=menu]')) window.__menuClicks++ }, true)
      })
      await touch('touchStart', [[at(0.5), y]])
      await pp.waitForTimeout(700)
      const opened = await menu.count()
      await touch('touchEnd', [])
      await pp.waitForTimeout(300)
      const menuClicks = await pp.evaluate(() => window.__menuClicks)
      if (!opened) why.push('long press did not open the menu; ')
      else if (menuClicks || !(await menu.count())) why.push('lifting a long press clicked the menu item under the finger; ')
      await pp.keyboard.press('Escape')

      // A plugin opens as a full-screen sheet with Apply on screen.
      await pp.keyboard.press('Control+k'); await pp.waitForTimeout(250)
      await pp.keyboard.type('PHATaSS'); await pp.waitForTimeout(400)
      await pp.keyboard.press('Enter'); await pp.waitForTimeout(900)
      const sheet = await pp.evaluate(() => {
        const f = document.querySelector('.win-frame')
        const a = f?.querySelector('.win-apply')?.getBoundingClientRect()
        return { isSheet: !!f?.classList.contains('is-sheet'), applyOnScreen: !!a && a.bottom <= innerHeight && a.right <= innerWidth }
      })
      if (!sheet.isSheet) why.push('plugin did not open as a sheet; ')
      if (!sheet.applyOnScreen) why.push('Apply is off screen in the sheet; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)

      // ⚠ A ZOOMED-OUT PAGE. On a mobile browser innerWidth / innerHeight are
      // the VISUAL viewport and grow when the page zooms out (anything
      // overflowing sideways does it): an iPhone 16 read 701 x 1518. Sized from
      // them, EQ stayed a floating desktop window with Apply off the screen.
      // The sheet has to follow the layout viewport, so the visual one is made
      // to lie here and EQ (narrow enough to float on a wide screen) must
      // still open as a sheet.
      await pp.evaluate(() => {
        Object.defineProperty(window, 'innerWidth', { get: () => 1400, configurable: true })
        Object.defineProperty(window, 'innerHeight', { get: () => 900, configurable: true })
      })
      await pp.keyboard.press('Control+k'); await pp.waitForTimeout(250)
      await pp.keyboard.type('EQ'); await pp.waitForTimeout(400)
      await pp.keyboard.press('Enter'); await pp.waitForTimeout(900)
      const zoomed = await pp.evaluate(() => {
        const f = document.querySelector('.win-frame')
        const a = f?.querySelector('.win-apply')?.getBoundingClientRect()
        const de = document.documentElement
        return { isSheet: !!f?.classList.contains('is-sheet'), applyOnScreen: !!a && a.bottom <= de.clientHeight && a.right <= de.clientWidth }
      })
      if (!zoomed.isSheet || !zoomed.applyOnScreen) why.push('with the page zoomed out a plugin floated with Apply off screen; ')
    } catch (e) {
      why.push(`threw: ${e.message.split('\n')[0]}; `)
    } finally {
      await phone.close()
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Phone (touch)'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }

  /*
   * The MOBILE SHELL (components/mobile/), which a touch phone gets by default:
   * the header's file switcher, a touch selection driving the action bar, Cut
   * through it, a category sheet, the Plugin Chain as a sheet with Apply on
   * screen, Play, the long-press menu, and "Use desktop layout".
   */
  {
    const before = errors.length
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 },
      hasTouch: true, isMobile: true, deviceScaleFactor: 2,
    })
    const pp = await phone.newPage()
    await pp.addInitScript(setChunkFrames, CHUNK_FRAMES)
    await pp.addInitScript(() => { window.showOpenFilePicker = undefined })
    pp.on('pageerror', e => errors.push(`PAGEERROR (mobile) ${e.message}`))
    const why = []
    try {
      await pp.goto(URL_, { waitUntil: 'networkidle' })
      if (!(await pp.locator('[data-testid=mobile-shell]').count())) why.push('a touch phone did not get the mobile shell; ')
      const chooserP = pp.waitForEvent('filechooser')
      await pp.getByText('Choose audio files').click()
      await (await chooserP).setFiles(wav)
      await pp.waitForTimeout(3000)
      if (!/WAV/.test(await pp.locator('[data-testid=mobile-file-switcher]').innerText())) why.push('the header does not show the file; ')
      // Idle: ONE selection bar, as on the desktop — the buttons that need a
      // selection are disabled and Select all is not; the empty scrollbar
      // rail is collapsed, and the total has centiseconds.
      const idleBar = pp.locator('[data-testid=mobile-selection-bar]')
      const dis = n => idleBar.getByRole('button', { name: n, exact: true }).isDisabled()
      if (!(await dis('Cut')) || !(await dis('Trim')) || await pp.locator('[data-testid=mobile-select-all]').isDisabled()) why.push('the idle selection bar does not disable exactly what needs a selection; ')
      const railH = await pp.evaluate(() => document.querySelector('.wf-track')?.getBoundingClientRect().height ?? -1)
      if (!(railH >= 0 && railH <= 5)) why.push(`the unscrollable rail is ${railH}px, not collapsed; `)
      if (!/of \d+:\d\d\.\d\d/.test(await pp.locator('[data-testid=mobile-total]').innerText())) why.push('the total has no centiseconds; ')

      const cdp = await phone.newCDPSession(pp)
      const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })),
      })
      const box = await pp.locator('canvas.waveform-canvas').boundingBox()
      const y = box.y + box.height / 2
      const at = f => box.x + box.width * f
      const length = () => pp.evaluate(async () =>
        (await import('/src/composables/useEditorState.js')).useEditorState().totalDuration.value)

      // A touch drag selects, with the magnifier up while the finger moves,
      // and the action bar shows the selection.
      const loupe = pp.locator('[data-testid=waveform-loupe]')
      await touch('touchStart', [[at(0.2), y]])
      for (let f = 0.25; f <= 0.5; f += 0.05) { await touch('touchMove', [[at(f), y]]); await pp.waitForTimeout(16) }
      await pp.waitForTimeout(100)
      if (!(await loupe.count())) why.push('no magnifier while a finger drags a selection; ')
      await touch('touchEnd', [])
      await pp.waitForTimeout(300)
      if (await loupe.count()) why.push('the magnifier stayed up after the finger lifted; ')
      const bar = pp.locator('[data-testid=mobile-selection-bar]')
      // The bar follows the selection: Select becomes Clear, and the buttons
      // that need a selection wake up. (The edge times and their nudge
      // buttons are MobileSelectionReadout, which the phone layout does not
      // mount; the nudge rules are unit-tested in selectionPrecision.test.js.)
      const sel = () => pp.evaluate(async () => {
        const s = (await import('/src/composables/useEditorState.js')).useEditorState().state.selection
        return s ? { ...s } : null
      })
      const s0 = await sel()
      if (!(s0 && s0.end - s0.start > 0.1)) why.push('a touch drag made no selection; ')
      if (!(await pp.locator('[data-testid=mobile-clear-selection]').count()) || await bar.getByRole('button', { name: 'Cut', exact: true }).isDisabled()) {
        why.push('a touch drag did not show the selection bar; ')
      }

      // Cut from the bar shortens the file.
      const lengthBefore = await length()
      await bar.getByRole('button', { name: 'Cut' }).click()
      await pp.waitForTimeout(300)
      if (!((await length()) < lengthBefore - 0.5)) why.push('Cut in the selection bar did not cut; ')

      // Long press still opens the edit menu.
      await touch('touchStart', [[at(0.5), y]])
      await pp.waitForTimeout(700)
      const menuOpened = await pp.locator('[role=menu][aria-label="Waveform actions"]').count()
      await touch('touchEnd', [])
      await pp.waitForTimeout(300)
      if (!menuOpened) why.push('long press did not open the menu; ')
      await pp.keyboard.press('Escape')

      // Effects opens ONE menu of every released effect (the chain's picker):
      // a plugin outside the old v1 list is in it, the one-tap edits are not,
      // and search narrows it.
      const menu = pp.locator('[data-testid=mobile-effects-menu]')
      const row = name => menu.locator('.picker-row').filter({ has: pp.locator(`text="${name}"`) })
      await pp.locator('[data-testid=mobile-effects]').click()
      await pp.waitForTimeout(400)
      if (!(await menu.count())) why.push('Effects did not open the menu; ')
      if (!(await row('LA Classic 76').count())) why.push('the menu does not list LA Classic 76; ')
      if (!(await row('Insert Silence').count())) why.push('the menu does not list Insert Silence under Edit; ')
      if (await row('Cut').count()) why.push('the menu lists Cut, which the selection bar holds; ')
      await menu.locator('input').fill('loud')
      await pp.waitForTimeout(150)
      if (!(await row('Loudness Normalize').count()) || (await row('LA Classic 76').count())) why.push('searching did not narrow the menu; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)
      if (await menu.count()) why.push('Escape did not close the menu; ')
      // …and a phone, with no Escape key, closes it from its ✕.
      await pp.locator('[data-testid=mobile-effects]').click()
      await pp.waitForTimeout(300)
      await menu.locator('[data-testid=picker-close]').click()
      await pp.waitForTimeout(300)
      if (await menu.count()) why.push('the menu\'s close button did not close it; ')

      // A rail view opens in the tool sheet, whose back returns to the menu.
      const tool = pp.locator('[data-testid=mobile-tool-sheet]')
      await pp.locator('[data-testid=mobile-effects]').click()
      await pp.waitForTimeout(300)
      await row('Fade').click()
      await pp.waitForTimeout(400)
      if (!(await tool.count())) why.push('Fade did not open in the tool sheet; ')
      if (await menu.count()) why.push('the menu stayed open over the tool sheet; ')
      await pp.locator('[data-testid=mobile-tool-back]').click()
      await pp.waitForTimeout(300)
      if (!(await menu.count()) || (await tool.count())) why.push('back did not return to the menu; ')
      // A plugin opens as a window sheet, and the menu closes.
      await row('Peak Normalize').click()
      await pp.waitForTimeout(800)
      const win = await pp.evaluate(() => !!document.querySelector('.win-frame.is-sheet'))
      if (!win) why.push('Peak Normalize did not open as a window sheet; ')
      if (await menu.count()) why.push('the menu stayed open under the window; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)
      // Escape closes the tool sheet before it clears the selection under it.
      const selAll = pp.locator('[data-testid=mobile-select-all]')
      if (await selAll.count()) await selAll.click()
      await pp.locator('[data-testid=mobile-effects]').click()
      await pp.waitForTimeout(300)
      await row('Fade').click()
      await pp.waitForTimeout(400)
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)
      if (await tool.count()) why.push('Escape left the tool sheet open; ')
      if (!(await pp.locator('[data-testid=mobile-clear-selection]').count())) why.push('Escape cleared the selection before closing the tool sheet; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)

      // The Plugin Chain opens as a sheet with Apply on screen.
      await pp.locator('[data-testid=mobile-tab-chain]').click()
      await pp.waitForTimeout(900)
      const chain = await pp.evaluate(() => {
        const f = document.querySelector('.win-frame')
        const a = f?.querySelector('.win-apply')?.getBoundingClientRect()
        return { isSheet: !!f?.classList.contains('is-sheet'), applyOnScreen: !!a && a.bottom <= innerHeight && a.right <= innerWidth }
      })
      if (!chain.isSheet || !chain.applyOnScreen) why.push('the chain did not open as a sheet with Apply on screen; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)

      // The file switcher: Add audio from the sheet adds a file; a row's tap
      // switches; Rename and Close are labelled buttons behind its ⋯.
      const fileSheet = pp.locator('[data-testid=mobile-file-sheet]')
      const fileRows = fileSheet.locator('.m-file-go')
      await pp.locator('[data-testid=mobile-file-switcher]').click()
      await pp.waitForTimeout(300)
      if (!(await fileSheet.count())) why.push('the file name did not open the switcher; ')
      const chooser2 = pp.waitForEvent('filechooser')
      await pp.locator('[data-testid=mobile-file-open]').click()
      await (await chooser2).setFiles(wav)
      await pp.waitForTimeout(2500)
      await pp.locator('[data-testid=mobile-file-switcher]').click()
      await pp.waitForTimeout(300)
      if ((await fileRows.count()) !== 2) why.push(`the switcher lists ${await fileRows.count()} files, not 2; `)
      if ((await fileRows.nth(1).getAttribute('aria-current')) !== 'true') why.push('the new file is not the active row; ')
      await fileRows.nth(0).click()
      await pp.waitForTimeout(300)
      if (await fileSheet.count()) why.push('switching did not close the sheet; ')
      await pp.locator('[data-testid=mobile-file-switcher]').click()
      await pp.waitForTimeout(300)
      if ((await fileRows.nth(0).getAttribute('aria-current')) !== 'true') why.push('tapping a row did not switch to it; ')
      // Escape in the rename field cancels the rename only: the selection on
      // the waveform and the switcher both stay.
      await pp.evaluate(async () => (await import('/src/composables/useEditorState.js')).useEditorState().selectAll())
      await fileSheet.locator('.m-file-more').nth(1).click()
      await pp.locator('[data-testid=mobile-file-rename]').click()
      await pp.locator('[data-testid=mobile-file-rename-input]').press('Escape')
      await pp.waitForTimeout(150)
      const afterEsc = await pp.evaluate(async () => !!(await import('/src/composables/useEditorState.js')).useEditorState().state.selection)
      if (!afterEsc) why.push('Escape in the rename field cleared the selection; ')
      if (!(await fileSheet.count())) why.push('Escape in the rename field closed the switcher; ')
      await fileSheet.locator('.m-file-more').nth(1).click()
      await pp.locator('[data-testid=mobile-file-rename]').click()
      await pp.locator('[data-testid=mobile-file-rename-input]').fill('Second take.wav')
      await pp.locator('[data-testid=mobile-file-rename-done]').click()
      await pp.waitForTimeout(200)
      if (!/Second take/.test(await fileRows.nth(1).innerText())) why.push('Rename did not rename the file; ')
      await fileSheet.locator('.m-file-more').nth(1).click()
      await pp.locator('[data-testid=mobile-file-close]').click()
      await pp.waitForTimeout(300)
      if ((await fileRows.count()) !== 1) why.push('Close did not close the file; ')
      // Above a short plugin window the file name is still tappable, and the
      // switcher it opens is on top of the window, not behind it; Escape
      // closes the switcher first.
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(350)
      if (await fileSheet.count()) why.push('Escape did not close the switcher; ')
      await pp.evaluate(async () => (await import('/src/composables/useWindows.js')).useWindows().openWindow('normalize'))
      await pp.waitForTimeout(600)
      await pp.locator('[data-testid=mobile-file-switcher]').click()
      await pp.waitForTimeout(400)
      const onTop = await pp.evaluate(() => {
        const r = document.querySelector('[data-testid=mobile-file-open]')?.getBoundingClientRect()
        if (!r) return false
        return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('[data-testid=mobile-file-sheet]')
      })
      if (!onTop) why.push('the switcher opened behind a plugin window; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(350)
      if (await fileSheet.count()) why.push('Escape did not close the switcher over a window; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)
      // The Effects menu takes over from the switcher.
      await pp.locator('[data-testid=mobile-file-switcher]').click()
      await pp.waitForTimeout(300)
      await pp.locator('[data-testid=mobile-effects]').click()
      await pp.waitForTimeout(400)
      if (await fileSheet.count()) why.push('opening the Effects menu left the switcher open; ')
      await pp.keyboard.press('Escape'); await pp.waitForTimeout(300)

      // Play starts and stops the transport.
      await pp.locator('[data-testid=mobile-play]').click()
      await pp.waitForTimeout(400)
      const playing = await pp.evaluate(async () =>
        (await import('/src/composables/useEditorState.js')).useEditorState().state.isPlaying)
      await pp.locator('[data-testid=mobile-play]').click()
      if (!playing) why.push('Play did not start playback; ')

      // "Use desktop layout" swaps the shell and keeps the file.
      await pp.locator('[data-testid=mobile-more]').click()
      await pp.locator('[data-testid=use-desktop-layout]').click()
      await pp.waitForTimeout(800)
      if (await pp.locator('[data-testid=mobile-shell]').count()) why.push('Use desktop layout did not swap the shell; ')
      if (!(await pp.locator('.selection-bar').count())) why.push('the desktop shell did not come up with the file; ')
      // ...and the desktop header offers the way back on a phone.
      await pp.locator('[data-testid=use-phone-layout]').click()
      await pp.waitForTimeout(800)
      if (!(await pp.locator('[data-testid=mobile-shell]').count())) why.push('Use phone layout did not bring the mobile shell back; ')
    } catch (e) {
      why.push(`threw: ${e.message.split("\n").slice(0, 3).join(" | ")}; `)
    } finally {
      await phone.close()
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Phone (mobile)'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }

  /**
   * STREAMED IMPORT (docs/disk-backed-audio-stage-2.md, step 5). A long file
   * is not decoded in memory: a worker decodes it a chunk at a time and each
   * chunk goes straight to disk. Files that long cannot be made here, so the
   * dev build's `wavely:stream-import` switch sends this short one the same
   * way: the worker, the store's writer, the document opened on a source that
   * was never in memory whole, its waveform from the peaks made on the way,
   * then playback, an edit over the whole file and its undo.
   */
  {
    const before = errors.length
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const sp = await ctx2.newPage()
    await sp.addInitScript(setChunkFrames, CHUNK_FRAMES)
    await sp.addInitScript(() => { window.showOpenFilePicker = undefined; localStorage.setItem('wavely:stream-import', '1') })
    sp.on('pageerror', e => errors.push(`PAGEERROR (streamed) ${e.message}`))
    sp.on('console', (m) => { if (m.type() === 'error') errors.push(`CONSOLE (streamed) ${m.text()}`) })
    const why = []
    try {
      await sp.goto(URL_, { waitUntil: 'networkidle' })
      const chooserS = sp.waitForEvent('filechooser')
      await sp.getByText('Choose audio files').click()
      await (await chooserS).setFiles(wav)
      let source = null
      for (let i = 0; i < 80 && !source; i++) {
        await sp.waitForTimeout(100)
        source = await sp.evaluate(() => {
          const b = window.__wavelyBuffers
          const id = b?.activeIds()[0]
          return id ? b.source(id) : null
        })
      }
      if (!source) why.push('no file opened; ')
      else {
        if (!source.streamed) why.push('the file was decoded in memory, not streamed; ')
        if (!source.onDisk) why.push('not every chunk of it is on disk; ')
        if (source.resident) why.push('the whole file is in memory; ')
        if (!(source.chunks > 4)) why.push(`only ${source.chunks} chunk(s); `)
      }
      if (await sp.locator('[data-testid=import-notice]').count()) why.push('the import notice is still up; ')
      const sKey = async (k, ms = 500) => { await sp.keyboard.press(k); await sp.waitForTimeout(ms) }
      await sKey('Space', 900); await sKey('Space')
      await sKey('Control+a')
      await sp.keyboard.press('Control+k'); await sp.waitForTimeout(250)
      await sp.keyboard.type('Reverse'); await sp.waitForTimeout(450)
      await sp.keyboard.press('Enter')
      let reversed = false
      for (let i = 0; i < 60 && !reversed; i++) {
        await sp.waitForTimeout(100)
        reversed = /Reversed/.test(await sp.evaluate(() => document.body.innerText))
      }
      if (!reversed) why.push('Reverse over a streamed file did not finish; ')
      await sKey('Space', 700); await sKey('Space')
      await sKey('Control+z', 700)
    } catch (err) {
      why.push(`threw: ${err.message.split('\n')[0]}; `)
    } finally {
      await ctx2.close()
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Streamed import'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }
  /**
   * STREAMED APPLY (docs/disk-backed-audio-stage-2.md, step 6). A region too
   * long to hold is rendered a window at a time and its result written
   * straight to disk. Regions that long cannot be made here, so the dev
   * build's `wavely:stream-apply` switch sends every apply that way: Reverse
   * (a streamed pass in the page, its edges then smoothed from audio that is
   * on disk), Mix Paste and a compressor's Apply (its worklet processor in a worker).
   * Each result must be a new source that is on disk and was never in memory
   * whole, must play, and must undo and redo.
   */
  {
    const before = errors.length
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const sa = await ctx3.newPage()
    await sa.addInitScript(setChunkFrames, CHUNK_FRAMES)
    await sa.addInitScript(() => { window.showOpenFilePicker = undefined; localStorage.setItem('wavely:stream-apply', '1') })
    sa.on('pageerror', e => errors.push(`PAGEERROR (streamed apply) ${e.message}`))
    sa.on('console', (m) => { if (m.type() === 'error') errors.push(`CONSOLE (streamed apply) ${m.text()}`) })
    const why = []
    try {
      await sa.goto(URL_, { waitUntil: 'networkidle' })
      const chooserA = sa.waitForEvent('filechooser')
      await sa.getByText('Choose audio files').click()
      await (await chooserA).setFiles(wav)
      await sa.waitForTimeout(3000)
      const aKey = async (k, ms = 500) => { await sa.keyboard.press(k); await sa.waitForTimeout(ms) }
      const active = () => sa.evaluate(() => {
        const b = window.__wavelyBuffers
        return b.activeIds().map(id => ({ id, ...b.source(id) }))
      })
      const original = (await active()).map(s => s.id)
      if (original.length !== 1) why.push(`${original.length} source(s) in the opened file; `)
      /** Wait for the timeline to play a source that was not there before; say what is wrong with it. */
      const landed = async (what, known) => {
        let fresh = []
        for (let i = 0; i < 150 && !fresh.length; i++) {
          await sa.waitForTimeout(100)
          fresh = (await active()).filter(s => !known.includes(s.id))
        }
        if (!fresh.length) { why.push(`${what} did not land; `); return known }
        // The result itself is the source with the most chunks (smoothed joins are tiny clips of their own).
        const result = fresh.reduce((a, b) => (b.chunks > a.chunks ? b : a))
        if (!result.onDisk) why.push(`${what}: its result is not on disk; `)
        if (!(result.chunks > 4)) why.push(`${what}: its result has ${result.chunks} chunk(s); `)
        return [...known, ...fresh.map(s => s.id)]
      }

      await aKey('Control+a')
      await sa.keyboard.press('Control+k'); await sa.waitForTimeout(250)
      await sa.keyboard.type('Reverse'); await sa.waitForTimeout(450)
      await sa.keyboard.press('Enter')
      let known = await landed('Reverse', original)
      await aKey('Space', 900); await aKey('Space')
      await aKey('Control+z', 700)
      if ((await active()).some(s => !original.includes(s.id))) why.push('undoing the streamed Reverse did not bring the file back; ')
      await aKey('Control+Shift+z', 700)
      await aKey('Space', 700); await aKey('Space')

      await aKey('Control+a')
      await sa.keyboard.press('Control+k'); await sa.waitForTimeout(250)
      await sa.keyboard.type('LA Vintage 2A'); await sa.waitForTimeout(450)
      await sa.keyboard.press('Enter'); await sa.waitForTimeout(1500)
      const apply = sa.locator('.win-frame .win-apply').first()
      if (!(await apply.count())) why.push('no Apply button in the compressor window; ')
      else {
        await apply.click()
        known = await landed('the compressor\'s Apply', known)
      }
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(500)
      await aKey('Space', 900); await aKey('Space')
      await aKey('Control+z', 700); await aKey('Control+Shift+z', 700)
      await aKey('Space', 700); await aKey('Space')

      // Loudness Normalize: measured, solved and written a window at a time
      // (one read of the file per pass), and re-measured the same way after.
      const palette = async (name, ms = 1500) => {
        await sa.keyboard.press('Control+k'); await sa.waitForTimeout(250)
        await sa.keyboard.type(name); await sa.waitForTimeout(450)
        await sa.keyboard.press('Enter'); await sa.waitForTimeout(ms)
      }
      await aKey('Control+a')
      await palette('Loudness Normalize', 2500)
      const normalize = sa.locator('.win-frame .win-apply').first()
      if (!(await normalize.count())) why.push('no Apply button in Loudness Normalize; ')
      else {
        await normalize.click()
        known = await landed('Loudness Normalize', known)
      }
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(500)
      await aKey('Space', 700); await aKey('Space')

      // Mix Paste: the clipboard read a window at a time and added to the
      // timeline's own windows.
      await aKey('Control+a')
      await aKey('Control+c')
      await palette('Mix Paste', 1200)
      const mixIn = sa.getByRole('button', { name: 'Mix In at Playhead' })
      if (!(await mixIn.count())) why.push('no Mix In button; ')
      else {
        await mixIn.click()
        known = await landed('Mix Paste', known)
      }
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(400)
      await aKey('Space', 700); await aKey('Space')
      await aKey('Control+z', 700); await aKey('Control+Shift+z', 700)

      // The measurements and scans that read the whole region: Statistics, and
      // the silence and hit detectors, each a window at a time on a worker.
      await palette('Statistics', 2500)
      const figures = await sa.evaluate(() => document.querySelector('.win-frame')?.innerText ?? '')
      if (!/-\d+(\.\d+)?/.test(figures)) why.push('Statistics shows no figure for a streamed file; ')
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(400)
      await palette('Remove Silences', 2500)
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(400)
      await palette('Beat Slicer', 2500)
      await sa.keyboard.press('Escape'); await sa.waitForTimeout(400)

      // Export (step 7): the file is encoded a window at a time to a file on
      // disk, and the download is read from there.
      await sa.keyboard.press('Control+e'); await sa.waitForTimeout(600)
      const download = sa.waitForEvent('download', { timeout: 30000 }).catch(() => null)
      await sa.getByRole('dialog', { name: 'Files' }).getByRole('button', { name: 'Export' }).click()
      const got = await download
      if (!got) why.push('the streamed Export delivered no file; ')
      else {
        const { statSync, readFileSync } = await import('node:fs')
        const path = await got.path()
        const head = readFileSync(path).subarray(0, 4).toString('latin1')
        if (statSync(path).size < 100_000) why.push(`the streamed Export is only ${statSync(path).size} bytes; `)
        if (head !== 'RIFF' && head !== 'fLaC' && !head.startsWith('\xff')) why.push(`the streamed Export starts with ${JSON.stringify(head)}; `)
        const kept = await sa.evaluate(async () => {
          const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('wavely-spill')
          let n = 0
          for await (const [, dir] of root.entries()) for await (const [name] of dir.entries()) if (name.startsWith('out-')) n++
          return n
        })
        if (kept !== 1) why.push(`${kept} output files on disk after one streamed Export, expected the one being downloaded; `)
      }
    } catch (err) {
      why.push(`threw: ${err.message.split('\n')[0]}; `)
    } finally {
      await ctx3.close()
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'Streamed apply'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }
  /**
   * AIFF. Chrome's decodeAudioData does not read it, so the editor decodes it
   * with its own PCM decoder (audio/loader.js): a short one whole, in the
   * import worker, into memory. Opened here, checked for its length and
   * channel count, and played.
   */
  {
    const before = errors.length
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const ap = await ctx3.newPage()
    await ap.addInitScript(() => { window.showOpenFilePicker = undefined })
    ap.on('pageerror', e => errors.push(`PAGEERROR (aiff) ${e.message}`))
    ap.on('console', (m) => { if (m.type() === 'error') errors.push(`CONSOLE (aiff) ${m.text()}`) })
    const why = []
    try {
      await ap.goto(URL_, { waitUntil: 'networkidle' })
      const chooserA = ap.waitForEvent('filechooser')
      await ap.getByText('Choose audio files').click()
      await (await chooserA).setFiles(aiff)
      let source = null
      for (let i = 0; i < 80 && !source; i++) {
        await ap.waitForTimeout(100)
        source = await ap.evaluate(() => {
          const b = window.__wavelyBuffers
          const id = b?.activeIds()[0]
          return id ? b.source(id) : null
        })
      }
      if (!source) why.push(`no file opened (${(await ap.evaluate(() => document.body.innerText)).match(/Couldn.t load[^\n]*|Unsupported[^\n]*/)?.[0] ?? 'no message'}); `)
      else {
        if (source.streamed) why.push('a 3 s file was streamed; ')
        const seconds = source.length / source.sampleRate
        if (Math.abs(seconds - 3) > 0.01) why.push(`${seconds.toFixed(3)} s long, not 3; `)
        if (source.channels !== 1) why.push(`${source.channels} channels; `)
      }
      const aKey = async (k, ms = 500) => { await ap.keyboard.press(k); await ap.waitForTimeout(ms) }
      await aKey('Space', 900); await aKey('Space')
    } catch (err) {
      why.push(`threw: ${err.message.split('\n')[0]}; `)
    } finally {
      await ctx3.close()
    }
    const fresh = errors.slice(before)
    const ok = why.length === 0 && fresh.length === 0
    if (!ok) failures++
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${'AIFF'.padEnd(16)} ${why.join('')}${fresh.join(' | ')}`)
  }
} finally {
  await browser.close()
  server?.kill()
}

console.log(failures ? `\n${failures} panel(s) failed` : '\nall panels opened clean')
process.exit(failures ? 1 : 0)
