/**
 * The task pages' shared "How to" pictures (`/tools/<slug>/`): the editor with
 * a recording open (step 1) and the Save dialog (step 3). Step 2 and the hero
 * use each effect's own screenshots from `npm run help:shots`, so only these
 * two are made here, from the real editor:
 *
 *   npm run tools:shots
 *   TOOL_SHOTS_URL=http://localhost:5199/ npm run tools:shots   # a running dev server
 *
 * Writes `public/tools/how/open.jpg` and `public/tools/how/save.jpg`. The clip
 * is the De-Esser page's dry take (`public/effects/de-esser/audio/`), opened
 * the way a visitor's file is: through a task page's drop zone.
 */
import { chromium } from 'playwright'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 5198
const BASE = process.env.TOOL_SHOTS_URL ?? `http://localhost:${PORT}/`
const OUT = join(ROOT, 'public/tools/how')
const CLIP = join(ROOT, 'public/effects/de-esser/audio/narration-off.mp3')

// A PRODUCTION build, served by `vite preview`: the dev server shows dev-only
// UI (the Master category) that the pictures must not advertise.
let server = null
const DIST = join(tmpdir(), 'wavely-tool-shots-dist')
const CLIP_COPY = join(tmpdir(), 'Chapter 03 - Narration.mp3')
copyFileSync(CLIP, CLIP_COPY)
if (!process.env.TOOL_SHOTS_URL) {
  const viteBin = join(ROOT, 'node_modules/vite/bin/vite.js')
  execFileSync(process.execPath, [viteBin, 'build', '--outDir', DIST, '--emptyOutDir'], { cwd: ROOT, stdio: 'ignore' })
  server = spawn(process.execPath, [viteBin, 'preview', '--outDir', DIST, '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' })
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE)).ok) break } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500))
  }
}

// A server left behind by a crash would answer for this one: stop ours on any exit.
process.on('exit', () => server?.kill())
mkdirSync(OUT, { recursive: true })
// The preinstalled browser where there is one (help-shots.mjs does the same).
const executablePath = existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const browser = await chromium.launch(executablePath ? { executablePath } : {})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 })
  await page.goto(new URL('tools/de-ess-audio/', BASE).href)
  await page.setInputFiles('[data-testid=tool-drop] input', CLIP_COPY)
  await page.waitForSelector('[data-testid=open-with] button', { timeout: 30000 })
  await page.click('[data-testid=open-with] button')
  // The effect window opens on it; the shared picture is the editor alone.
  await page.waitForTimeout(1500)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  // Stopped, with the playhead a little way in rather than mid-play.
  await page.keyboard.press('Space')
  await page.waitForTimeout(800)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(OUT, 'open.jpg'), type: 'jpeg', quality: 82 })

  await page.keyboard.press('Control+s')
  const dialog = page.locator('[role=dialog]').first()
  await dialog.waitFor({ timeout: 10000 })
  // Not with the name field's text selected.
  await page.evaluate(() => { document.activeElement?.blur?.(); window.getSelection()?.removeAllRanges() })
  await page.waitForTimeout(600)
  await dialog.screenshot({ path: join(OUT, 'save.jpg'), type: 'jpeg', quality: 82 })
  console.log(`Wrote ${OUT}/open.jpg and save.jpg`)
} finally {
  await browser.close()
  server?.kill()
}
