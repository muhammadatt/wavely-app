/**
 * Writes the saved waveform outline (src/marketing/savedPeaks.js) for every
 * rendered marketing clip, from the MP3s already in public/ — no dry sources
 * needed. `npm run marketing:render` writes it as it renders; this fills in
 * clips rendered before outlines existed, or kept from an earlier render.
 *
 *   npm run marketing:peaks [-- <window-id>…] [--force]
 *
 * Without --force a clip that already has an outline is left alone.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { encodeSavedPeaks } from '../src/marketing/savedPeaks.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = join(ROOT, 'src/content/marketing/audio')
const args = process.argv.slice(2)
const force = args.includes('--force')
const only = args.filter(a => !a.startsWith('--'))

/** An MP3 as float channels, through ffmpeg. */
function decode(path, channels) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-ac', String(channels), '-'], { maxBuffer: 1 << 30 })
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr.toString().trim()}`)
  const all = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4)
  const n = Math.floor(all.length / channels)
  return Array.from({ length: channels }, (_, c) => {
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) out[i] = all[i * channels + c]
    return out
  })
}

let wrote = 0, failures = 0
for (const file of readdirSync(DIR).filter(f => f.endsWith('.json')).sort()) {
  const id = file.slice(0, -5)
  if (only.length && !only.includes(id)) continue
  const path = join(DIR, file)
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  let changed = false
  for (const [sid, a] of Object.entries(manifest.samples ?? {})) {
    if (a.peaks && !force) continue
    const off = join(ROOT, 'public', a.off), on = join(ROOT, 'public', a.on)
    if (!existsSync(off) || !existsSync(on)) { console.log(`skip  ${id}/${sid}: takes missing`); continue }
    try {
      const ch = a.channels ?? 1
      a.peaks = encodeSavedPeaks(decode(off, ch), decode(on, ch))
      changed = true; wrote++
      console.log(`ok    ${id}/${sid}`)
    } catch (err) {
      console.log(`FAIL  ${id}/${sid}: ${err.message}`); failures++
    }
  }
  if (changed) writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
}
console.log(`${wrote} outline${wrote === 1 ? '' : 's'} written`)
process.exit(failures ? 1 : 0)
