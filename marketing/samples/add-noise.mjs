// add-noise.mjs RAW_DIR OUT_ROOT — rebuilds Spectral Denoise's dry sources by
// adding the noise each sample's brief describes to a clean take, so the page
// has a known problem to fix. Output: OUT_ROOT/spectral-denoise/<id>.wav,
// 24-bit 44.1 kHz, the source's channel count (each channel its own noise).
//
// Sources (SOURCES below): the fan take is an ElevenLabs download,
// RAW_DIR/fan.mp3; the other three reuse clips already on the site — the
// editor's demo drum loop (looped to ~21 s), VoxPressor's British male
// audiobook read and Peak Normalize's quiet male narration (their dry takes).
// A source that is missing is skipped.
//
// The source is set to a −3 dBFS peak first, then the noise is added at a fixed
// RMS under it. Every noise is SEEDED, so a re-run makes the same file.
//
//   drums      NOTHING added: the loop carries its own room noise, so it is
//              written as it is (looped, level untouched)
//   fan        a computer fan: pink noise with a low-mid hump, a 120 Hz motor
//              tone and its harmonics, and a faint 2.4 kHz bearing whine
//   audiobook  room tone with HVAC: pink noise plus a slow-moving rumble below 120 Hz
//   rising     quiet room tone, then an air conditioner switching on at 7.5 s (a
//              1 s swell to 14 dB louder) — the case ADAPTIVE is for
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [RAW, OUT] = process.argv.slice(2)
if (!RAW || !OUT) { console.error('usage: node add-noise.mjs RAW_DIR OUT_ROOT'); process.exit(1) }
const SR = 44100

function ffmpeg(args, input) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { input, maxBuffer: 1 << 30 })
  if (r.status !== 0) throw new Error(String(r.stderr))
  return r.stdout
}
/** Interleaved float32 at SR, keeping the source's channel count. */
function decode(path, loops = 1) {
  const pre = loops > 1 ? ['-stream_loop', String(loops - 1)] : []
  const b = ffmpeg([...pre, '-i', path, '-ar', String(SR), '-f', 'f32le', '-'])
  const ch = Number(String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=channels', '-of', 'csv=p=0', path]).stdout).trim()) || 1
  return { x: new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), ch }
}
function writeWav(x, ch, path) {
  ffmpeg(['-y', '-f', 'f32le', '-ar', String(SR), '-ac', String(ch), '-i', '-', '-c:a', 'pcm_s24le', path], Buffer.from(x.buffer))
}
const rmsDb = x => { let s = 0; for (const v of x) s += v * v; return 10 * Math.log10(s / x.length) }
const peakDb = x => { let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return 20 * Math.log10(p) }
const gain = (x, db) => { const g = 10 ** (db / 20); for (let i = 0; i < x.length; i++) x[i] *= g; return x }

function rng(seed) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1 }
}
const white = (n, seed) => { const r = rng(seed); const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = r(); return x }
/** Paul Kellet's pink filter. */
function pink(n, seed) {
  const w = white(n, seed), x = new Float32Array(n)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
  for (let i = 0; i < n; i++) {
    const v = w[i]
    b0 = 0.99886 * b0 + v * 0.0555179; b1 = 0.99332 * b1 + v * 0.0750759
    b2 = 0.969 * b2 + v * 0.153852; b3 = 0.8665 * b3 + v * 0.3104856
    b4 = 0.55 * b4 + v * 0.5329522; b5 = -0.7616 * b5 - v * 0.016898
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + v * 0.5362; b6 = v * 0.115926
  }
  return x
}
/** One-pole low-pass at `hz`. */
function lowpass(x, hz) {
  const a = Math.exp(-2 * Math.PI * hz / SR); const y = new Float32Array(x.length); let s = 0
  for (let i = 0; i < x.length; i++) { s = a * s + (1 - a) * x[i]; y[i] = s }
  return y
}
const mixInto = (dst, src, k = 1) => { for (let i = 0; i < dst.length; i++) dst[i] += k * src[i]; return dst }
const atRms = (x, db) => gain(x, db - rmsDb(x))

const NOISE = {
  fan(n, seed = 0) {
    const body = pink(n, 202 + seed)
    mixInto(body, lowpass(pink(n, 203 + seed), 500), 2.5)
    const tone = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const t = i / SR, wob = 1 + 0.002 * Math.sin(2 * Math.PI * 0.3 * t)
      tone[i] = Math.sin(2 * Math.PI * 120 * wob * t) + 0.5 * Math.sin(2 * Math.PI * 240 * wob * t)
        + 0.25 * Math.sin(2 * Math.PI * 360 * wob * t) + 0.06 * Math.sin(2 * Math.PI * 2400 * wob * t)
    }
    atRms(body, -45)
    return mixInto(body, atRms(tone, -56))
  },
  audiobook(n, seed = 0) {
    const tone = atRms(pink(n, 303 + seed), -49)
    const rumble = lowpass(lowpass(white(n, 304 + seed), 120), 120)
    for (let i = 0; i < n; i++) rumble[i] *= 1 + 0.3 * Math.sin(2 * Math.PI * 0.15 * i / SR)
    return mixInto(tone, atRms(rumble, -50))
  },
  rising(n, seed = 0) {
    const quiet = atRms(pink(n, 404 + seed), -60)
    const ac = pink(n, 405 + seed)
    mixInto(ac, lowpass(white(n, 406 + seed), 300), 3)
    atRms(ac, -46)
    for (let i = 0; i < n; i++) {
      const t = i / SR
      const env = t < 7.5 ? 0 : t < 8.5 ? 0.5 - 0.5 * Math.cos(Math.PI * (t - 7.5)) : 1
      ac[i] *= env
    }
    return mixInto(quiet, ac)
  },
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const SOURCES = {
  drums: { path: join(ROOT, 'public/samples/drum-loop.mp3'), loops: 8, asIs: true },
  fan: { path: join(RAW, 'fan.mp3') },
  audiobook: { path: join(ROOT, 'public/effects/voxpressor/audio/audiobook-male-off.mp3') },
  rising: { path: join(ROOT, 'public/effects/peak-normalize/audio/quiet-off.mp3') },
}

mkdirSync(join(OUT, 'spectral-denoise'), { recursive: true })
for (const [id, src] of Object.entries(SOURCES)) {
  if (!existsSync(src.path)) { console.log(`${id}: no source at ${src.path}, skipped`); continue }
  const { x: dry, ch } = decode(src.path, src.loops)
  if (src.asIs) {
    writeWav(dry, ch, join(OUT, 'spectral-denoise', `${id}.wav`))
    console.log(`${id}: ${ch} ch, ${(dry.length / ch / SR).toFixed(1)} s, as is, rms ${rmsDb(dry).toFixed(1)} dBFS, peak ${peakDb(dry).toFixed(1)}`)
    continue
  }
  gain(dry, -3 - peakDb(dry))
  const n = dry.length / ch
  const x = Float32Array.from(dry)
  let noiseRms = 0
  for (let c = 0; c < ch; c++) {
    const noise = NOISE[id](n, 1000 * c)
    noiseRms += rmsDb(noise) / ch
    for (let i = 0; i < n; i++) x[i * ch + c] += noise[i]
  }
  const p = peakDb(x)
  if (p > -0.5) gain(x, -0.5 - p)
  writeWav(x, ch, join(OUT, 'spectral-denoise', `${id}.wav`))
  console.log(`${id}: ${ch} ch, ${(n / SR).toFixed(1)} s, source rms ${rmsDb(dry).toFixed(1)} dBFS, noise rms ${noiseRms.toFixed(1)}, peak ${peakDb(x).toFixed(1)}`)
}
