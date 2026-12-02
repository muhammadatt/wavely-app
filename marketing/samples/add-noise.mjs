// add-noise.mjs RAW_DIR OUT_ROOT — rebuilds Spectral Denoise's dry sources from
// clean ElevenLabs takes (RAW_DIR/<id>.mp3: hiss, fan, room, rising) by adding
// the noise each sample's brief describes, so the page has a known problem to
// fix. Output: OUT_ROOT/spectral-denoise/<id>.wav, 24-bit 44.1 kHz mono.
//
// The voice is set to a −3 dBFS peak first, then the noise is added at a fixed
// RMS under it. Every noise is SEEDED, so a re-run makes the same file.
//
//   hiss    preamp / interface hiss: white noise tilted up (+6 dB/oct above ~3 kHz)
//   fan     a computer fan: pink noise with a low-mid hump, a 120 Hz motor tone
//           and its harmonics, and a faint 2.4 kHz bearing whine
//   room    room tone with HVAC: pink noise plus a slow-moving rumble below 120 Hz
//   rising  quiet room tone, then an air conditioner switching on at 7.5 s (a
//           1 s swell to 14 dB louder) — the case ADAPTIVE is for
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const [RAW, OUT] = process.argv.slice(2)
if (!RAW || !OUT) { console.error('usage: node add-noise.mjs RAW_DIR OUT_ROOT'); process.exit(1) }
const SR = 44100

function ffmpeg(args, input) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { input, maxBuffer: 1 << 30 })
  if (r.status !== 0) throw new Error(String(r.stderr))
  return r.stdout
}
function decode(path) {
  const b = ffmpeg(['-i', path, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'])
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}
function writeWav(x, path) {
  ffmpeg(['-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', '-', '-c:a', 'pcm_s24le', path], Buffer.from(x.buffer))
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
  hiss(n) {
    const w = white(n, 101)
    const tilt = new Float32Array(n)
    for (let i = 1; i < n; i++) tilt[i] = w[i] - 0.55 * w[i - 1]
    return atRms(tilt, -47)
  },
  fan(n) {
    const body = pink(n, 202)
    mixInto(body, lowpass(pink(n, 203), 500), 2.5)
    const tone = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const t = i / SR, wob = 1 + 0.002 * Math.sin(2 * Math.PI * 0.3 * t)
      tone[i] = Math.sin(2 * Math.PI * 120 * wob * t) + 0.5 * Math.sin(2 * Math.PI * 240 * wob * t)
        + 0.25 * Math.sin(2 * Math.PI * 360 * wob * t) + 0.06 * Math.sin(2 * Math.PI * 2400 * wob * t)
    }
    atRms(body, -45)
    return mixInto(body, atRms(tone, -56))
  },
  room(n) {
    const tone = atRms(pink(n, 303), -49)
    const rumble = lowpass(lowpass(white(n, 304), 120), 120)
    for (let i = 0; i < n; i++) rumble[i] *= 1 + 0.3 * Math.sin(2 * Math.PI * 0.15 * i / SR)
    return mixInto(tone, atRms(rumble, -50))
  },
  rising(n) {
    const quiet = atRms(pink(n, 404), -60)
    const ac = pink(n, 405)
    mixInto(ac, lowpass(white(n, 406), 300), 3)
    atRms(ac, -46)
    for (let i = 0; i < n; i++) {
      const t = i / SR
      const env = t < 7.5 ? 0 : t < 8.5 ? 0.5 - 0.5 * Math.cos(Math.PI * (t - 7.5)) : 1
      ac[i] *= env
    }
    return mixInto(quiet, ac)
  },
}

mkdirSync(join(OUT, 'spectral-denoise'), { recursive: true })
for (const id of Object.keys(NOISE)) {
  const voice = decode(join(RAW, `${id}.mp3`))
  gain(voice, -3 - peakDb(voice))
  const noise = NOISE[id](voice.length)
  const x = mixInto(Float32Array.from(voice), noise)
  const p = peakDb(x)
  if (p > -0.5) gain(x, -0.5 - p)
  writeWav(x, join(OUT, 'spectral-denoise', `${id}.wav`))
  console.log(`${id}: voice rms ${rmsDb(voice).toFixed(1)} dBFS, noise rms ${rmsDb(noise).toFixed(1)}, peak ${peakDb(x).toFixed(1)}`)
}
