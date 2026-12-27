import { test } from 'node:test'
import assert from 'node:assert/strict'

import { expint1, lsaGain, learnNoiseProfile, overSubtractionFor } from '../../src/audio/dsp/spectralDenoise.js'
import { processDenoiserBuffer, DENOISER_LATENCY_SAMPLES } from '../../src/audio/denoiserProcessor.js'

const SR = 44100

/** Deterministic white noise. */
function noise(n, amp, seed = 1) {
  let s = seed >>> 0
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    out[i] = ((s / 4294967296) * 2 - 1) * amp
  }
  return out
}

/** A crude voiced "phrase": harmonics of 140 Hz, on for 1 s, off for 0.6 s. */
function phrases(n) {
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    if (t % 1.6 > 1) continue
    let v = 0
    for (let h = 1; h <= 20; h++) v += Math.sin(2 * Math.PI * 140 * h * t) / h
    out[i] = 0.15 * v
  }
  return out
}

function rmsDb(x, a = 0, b = x.length) {
  let acc = 0
  for (let i = a; i < b; i++) acc += x[i] * x[i]
  return 10 * Math.log10(acc / (b - a) + 1e-30)
}

test('E1 matches known values', () => {
  // E1(0.5) = 0.5597736, E1(1) = 0.2193839, E1(3) = 0.01304838
  assert.ok(Math.abs(expint1(0.5) - 0.5597736) < 1e-6)
  assert.ok(Math.abs(expint1(1) - 0.2193839) < 1e-4)
  assert.ok(Math.abs(expint1(3) - 0.01304838) < 1e-5)
})

test('the LSA gain is in (0, 1], rises with SNR and tends to the Wiener gain at high SNR', () => {
  assert.ok(lsaGain(0.01, 1) > 0 && lsaGain(0.01, 1) < 0.2)
  assert.ok(lsaGain(1, 2) < lsaGain(10, 11))
  assert.ok(Math.abs(lsaGain(100, 101) - 100 / 101) < 1e-3)
  assert.ok(lsaGain(1e-3, 1e-3) <= 1)
})

test('auto profile learning finds the pauses and reports the gap', () => {
  const n = SR * 8
  const v = phrases(n)
  const nz = noise(n, 0.01)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const p = learnNoiseProfile(x)
  assert.ok(p.ok)
  // Uniform noise of amplitude 0.01 has RMS 0.01/√3 → −44.8 dBFS.
  assert.ok(Math.abs(p.noiseDb - -44.8) < 1.5, `noise ${p.noiseDb}`)
  assert.ok(p.gapDb > 20, `gap ${p.gapDb}`)
})

test('no profile: a pure delay of the latency', () => {
  const x = noise(SR, 0.3)
  const { channelData } = processDenoiserBuffer([x], SR, { profile: null })
  const y = channelData[0]
  let maxErr = 0
  for (let i = DENOISER_LATENCY_SAMPLES; i < x.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(y[i] - x[i - DENOISER_LATENCY_SAMPLES]))
  }
  assert.ok(maxErr < 1e-6, `max error ${maxErr}`)
})

test('noise in the pauses drops by about the Reduction, the voice is barely touched', () => {
  const n = SR * 8
  const v = phrases(n)
  const nz = noise(n, 0.01, 7)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const { profile } = learnNoiseProfile(x)

  const L = DENOISER_LATENCY_SAMPLES
  const { channelData } = processDenoiserBuffer([x], SR, { profile, reductionDb: 12 })
  const y = channelData[0].subarray(L)

  // A pause well inside the file: the cycle is 1.6 s with the voice off for its last 0.6, so 5.8–6.4 s.
  const a = Math.round(5.9 * SR), b = Math.round(6.3 * SR)
  const drop = rmsDb(x, a, b) - rmsDb(y, a, b)
  assert.ok(drop > 9 && drop < 13, `pause drop ${drop.toFixed(2)} dB`)

  // In a phrase the voice dominates; level must stay within 1 dB.
  const c = Math.round(4.9 * SR), d = Math.round(5.5 * SR)
  const voiceLoss = rmsDb(x, c, d) - rmsDb(y, c, d)
  assert.ok(Math.abs(voiceLoss) < 1, `voice change ${voiceLoss.toFixed(2)} dB`)

  // And the output is closer to the clean voice than the input was.
  let errIn = 0, errOut = 0
  for (let i = c; i < d; i++) {
    errIn += (x[i] - v[i]) ** 2
    errOut += (y[i] - v[i]) ** 2
  }
  assert.ok(errOut < errIn * 0.5, `in-phrase error ${10 * Math.log10(errOut / errIn)} dB`)
})

test('stereo: one shared gain, so identical channels stay identical', () => {
  const n = SR * 3
  const x = noise(n, 0.05, 3)
  const { profile } = learnNoiseProfile(x, { mode: 'all' })
  const { channelData } = processDenoiserBuffer([x, x], SR, { profile })
  for (let i = 0; i < n; i += 97) assert.equal(channelData[0][i], channelData[1][i])
})

// ── ADAPTIVE mode ───────────────────────────────────────────────────────────

import {
  NoiseTracker, powerToRmsDb, DENOISE_FFT_SIZE, DENOISE_HOP_SIZE,
} from '../../src/audio/dsp/spectralDenoise.js'
import { DENOISER_ADAPTIVE_PREROLL_S, DenoiserKernel } from '../../src/audio/denoiserProcessor.js'
import { getFFT, rfftBinCount } from '../../src/audio/dsp/fft.js'
import { hannPeriodic } from '../../src/audio/dsp/stft.js'

/** Run a tracker over `x`; [time, tracked noise dBFS, live noise view] per frame. */
function track(x, seed = null) {
  const N = DENOISE_FFT_SIZE, H = DENOISE_HOP_SIZE
  const bins = rfftBinCount(N), fft = getFFT(N), w = hannPeriodic(N)
  const tr = new NoiseTracker(bins, SR)
  if (seed) tr.seed(seed)
  const fr = new Float64Array(N), re = new Float64Array(bins), im = new Float64Array(bins), P = new Float64Array(bins)
  const out = []
  for (let o = 0; o + N <= x.length; o += H) {
    for (let i = 0; i < N; i++) fr[i] = x[o + i] * w[i]
    fft.rfft(fr, re, im)
    for (let k = 0; k < bins; k++) P[k] = re[k] * re[k] + im[k] * im[k]
    const nz = tr.update(P)
    out.push({ t: (o + N / 2) / SR, db: powerToRmsDb(nz), nz: Float64Array.from(nz) })
  }
  return out
}
const at = (rows, t) => rows.find(r => r.t >= t)

/** White noise whose amplitude is `amp(t)`. */
function noiseOf(n, amp, seed = 11) {
  const z = noise(n, 1, seed)
  for (let i = 0; i < n; i++) z[i] *= amp(i / SR)
  return z
}
const uniformDb = a => 20 * Math.log10(a / Math.sqrt(3))

test('tracker: on steady noise it lands on the level a learned profile measures', () => {
  const x = noiseOf(SR * 6, () => 0.01)
  const learned = learnNoiseProfile(x, { mode: 'all' })
  const rows = track(x)
  // The sliding minimum reads ~0.8 dB low on steady noise — frames the
  // detection calls present are the louder ones, and are left out. Threshold's
  // +3 dB default dwarfs it.
  assert.ok(Math.abs(at(rows, 5).db - learned.noiseDb) < 1, `${at(rows, 5).db} vs ${learned.noiseDb}`)
})

test('tracker: follows a 10 dB rise within 1 dB in 3.5 s, and a fall within 1 dB in 1 s', () => {
  // A rise waits for the sliding minimum's 2.5 s window to pass: the price of a
  // minimum that speech cannot raise. Measured 3.2 s (the continuous minimum
  // it replaced: 2.0 s); the fall is immediate either way (0.73 s).
  const up = track(noiseOf(SR * 12, t => (t < 6 ? 0.01 : 0.0316)))
  assert.ok(Math.abs(at(up, 9.5).db - uniformDb(0.0316)) < 1, `rise: ${at(up, 9.5).db}`)
  const down = track(noiseOf(SR * 12, t => (t < 6 ? 0.0316 : 0.01)))
  assert.ok(Math.abs(at(down, 7).db - uniformDb(0.01)) < 1, `fall: ${at(down, 7).db}`)
})

test('tracker: a voiced onset does not leak into the noise, and 2 s of a held note is not taken for noise', () => {
  const n = SR * 8
  const x = noiseOf(n, () => 0.01)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    if (t > 4 && t < 6) for (let h = 1; h <= 10; h++) x[i] += (0.1 / h) * Math.sin(2 * Math.PI * 150 * h * t)
  }
  const ref = learnNoiseProfile(x.subarray(0, 3 * SR), { mode: 'all' }).profile
  const rows = track(x)
  const before = at(rows, 3.9).nz
  const during = at(rows, 5.9).nz
  for (const h of [1, 2, 3, 5]) {
    const k = Math.round((150 * h * DENOISE_FFT_SIZE) / SR)
    const rise = 10 * Math.log10(during[k] / before[k])
    assert.ok(rise < 1, `harmonic ${h}: noise estimate rose ${rise.toFixed(1)} dB under the note`)
    assert.ok(10 * Math.log10(during[k] / ref[k]) < 3, `harmonic ${h} sits near the true noise`)
  }
})

test('tracker: seeded from a profile, it starts where the profile is', () => {
  const x = noiseOf(SR * 3, () => 0.01)
  const learned = learnNoiseProfile(x, { mode: 'all' })
  const rows = track(x, learned.profile)
  assert.ok(Math.abs(rows[1].db - learned.noiseDb) < 0.3, `${rows[1].db} vs ${learned.noiseDb}`)
})

test('adaptive kernel: keeps reducing after the noise rises, where a learned profile from before cannot', () => {
  const n = SR * 14
  const v = phrases(n)
  const nz = noiseOf(n, t => (t < 6 ? 0.01 : 0.0316), 5)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const L = DENOISER_LATENCY_SAMPLES
  const { profile } = learnNoiseProfile(x.subarray(0, 6 * SR))
  const learned = processDenoiserBuffer([x], SR, { profile, reductionDb: 12 }).channelData[0].subarray(L)
  const adaptive = processDenoiserBuffer([x], SR, { profile, reductionDb: 12, noiseMode: 'adaptive' }).channelData[0].subarray(L)
  // A pause: the voice is off for the last 0.6 s of each 1.6 s cycle, so 12.2–12.8 s.
  const a = Math.round(12.3 * SR), b = Math.round(12.7 * SR)
  const dropLearned = rmsDb(x, a, b) - rmsDb(learned, a, b)
  const dropAdaptive = rmsDb(x, a, b) - rmsDb(adaptive, a, b)
  assert.ok(dropLearned < 4, `learned profile from before the rise: ${dropLearned.toFixed(2)} dB`)
  assert.ok(dropAdaptive > 9, `adaptive: ${dropAdaptive.toFixed(2)} dB`)
  // And the voice still comes through in a phrase.
  const c = Math.round(9.7 * SR), d = Math.round(10.3 * SR)
  assert.ok(Math.abs(rmsDb(x, c, d) - rmsDb(adaptive, c, d)) < 1.5)
})

test('adaptive kernel: a render with the pre-roll converges on the continuous one', () => {
  const n = SR * 12
  const v = phrases(n)
  const nz = noiseOf(n, () => 0.01, 9)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const L = DENOISER_LATENCY_SAMPLES
  const params = { reductionDb: 12, noiseMode: 'adaptive' }
  const whole = processDenoiserBuffer([x], SR, params).channelData[0]
  // A region at ~7 s, rendered from its pre-roll: the start sits on the
  // continuous render's hop grid so the only difference is the tracker's state.
  const pre = Math.round((DENOISER_ADAPTIVE_PREROLL_S * SR) / DENOISE_HOP_SIZE) * DENOISE_HOP_SIZE
  const start = Math.round((7 * SR) / DENOISE_HOP_SIZE) * DENOISE_HOP_SIZE
  const part = processDenoiserBuffer([x.subarray(start - pre)], SR, params).channelData[0]
  // From the region's start (whole: start + L; part: pre + L), one second.
  let err = 0, sig = 0
  for (let i = 0; i < SR; i++) {
    const w0 = whole[start + L + i], p0 = part[pre + L + i]
    err += (w0 - p0) ** 2
    sig += w0 * w0
  }
  const db = 10 * Math.log10(err / sig)
  assert.ok(db < -30, `region vs continuous: ${db.toFixed(1)} dB`)
})

test('learned mode ignores the tracker: adaptive params off are bit-identical to no noiseMode', () => {
  const x = noise(SR * 2, 0.05, 4)
  const { profile } = learnNoiseProfile(x, { mode: 'all' })
  const a = processDenoiserBuffer([x], SR, { profile }).channelData[0]
  const b = processDenoiserBuffer([x], SR, { profile, noiseMode: 'learned' }).channelData[0]
  for (let i = 0; i < a.length; i += 31) assert.equal(a[i], b[i])
})

test('adaptive kernel: digital silence (a stopped transport, an edit) does not drag the estimate down', () => {
  const n = SR * 9
  const x = noiseOf(n, t => (t >= 3 && t < 6 ? 0 : 0.01), 13)
  const k = new DenoiserKernel(SR)
  k.setParams({ noiseMode: 'adaptive' })
  const out = new Float32Array(n)
  let before = null, after = null
  for (let o = 0; o < n; o += 128) {
    k.process([x.subarray(o, o + 128)], [out.subarray(o, o + 128)], 128)
    if (before === null && o >= 2.9 * SR) before = powerToRmsDb(k.tracker.noise)
    if (after === null && o >= 5.9 * SR) after = powerToRmsDb(k.tracker.noise)
  }
  // Without the skip it falls to the floor. What is left (≈ −0.4 dB) is the
  // four frames straddling the edge: partly silent, above the floor, so they
  // count — gating those harder would also stop a real fall being followed.
  assert.ok(Math.abs(after - before) < 0.6, `estimate moved ${(after - before).toFixed(2)} dB through 3 s of silence`)
})

test('learnNoiseProfile withFrames: the chosen frames are the quiet ones, in order', () => {
  // 2 s of loud tone with a 0.5 s quiet gap in the middle.
  const sr = 44100
  const x = new Float32Array(sr * 2)
  for (let i = 0; i < x.length; i++) {
    const quiet = i > sr * 0.75 && i < sr * 1.25
    x[i] = (quiet ? 0.001 : 0.3) * Math.sin(2 * Math.PI * 220 * i / sr) + 0.0005 * Math.sin(i * 12.9898)
  }
  const r = learnNoiseProfile(x, { withFrames: true })
  assert.ok(r.ok)
  assert.equal(r.chosenFrames.length, r.frames)
  for (let i = 1; i < r.chosenFrames.length; i++) assert.ok(r.chosenFrames[i] > r.chosenFrames[i - 1])
  for (const f of r.chosenFrames) {
    const centre = (f * 512 + 1024) / sr
    assert.ok(centre > 0.74 && centre < 1.26, `frame at ${centre.toFixed(3)} s is in the gap`)
  }
  assert.equal(learnNoiseProfile(x).chosenFrames, undefined)
})

test('learned profile: unbiased on clean noise, and speech in the quiet frames barely moves it', () => {
  const sr = 44100
  const n = sr * 20
  let seed = 7
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1 }
  const noise = new Float32Array(n)
  for (let i = 0; i < n; i++) noise[i] = 0.003 * rnd()
  const clean = learnNoiseProfile(noise, { mode: 'all', sampleRate: sr })
  // White noise: the profile's level across 250 Hz–4 kHz matches the theoretical
  // periodogram level (σ²·Σw² per bin) to a fraction of a dB, and the excess is ~0.
  const sumW2 = 2048 * 0.375
  const expected = 10 * Math.log10((0.003 ** 2 / 3) * sumW2)
  const k0 = Math.round(250 / sr * 2048), k1 = Math.round(4000 / sr * 2048)
  let acc = 0
  for (let k = k0; k <= k1; k++) acc += 10 * Math.log10(clean.profile[k])
  assert.ok(Math.abs(acc / (k1 - k0 + 1) - expected) < 0.5, 'unbiased')
  assert.ok(Math.abs(clean.excessDb) < 1, `excess ${clean.excessDb.toFixed(2)} on clean noise`)

  // A quarter of the room-tone selection is a loud vowel: the median holds, the excess shows it.
  const mixed = Float32Array.from(noise)
  for (let i = 0; i < n / 4; i++) mixed[i] += 0.05 * Math.sin(2 * Math.PI * 300 * i / sr) + 0.03 * Math.sin(2 * Math.PI * 1200 * i / sr)
  const m = learnNoiseProfile(mixed, { mode: 'all', sampleRate: sr })
  for (const hz of [300, 1200]) {
    const k = Math.round(hz / sr * 2048)
    const off = 10 * Math.log10(m.profile[k] / clean.profile[k])
    assert.ok(off < 6, `${hz} Hz: profile ${off.toFixed(1)} dB over the clean one (a mean reads ~+30)`)
  }
  assert.ok(m.excessDb < 1, 'tones touch a few bins: the excess, a median over bins, stays put')

  // Broadband bursts in a third of the frames (speech-like energy across the
  // voice bands) read as an excess well past the warning's 4 dB.
  const bursty = Float32Array.from(noise)
  for (let i = 0; i < n; i++) if (Math.floor(i / 4410) % 3 === 0) bursty[i] += 0.03 * rnd()
  const b = learnNoiseProfile(bursty, { mode: 'all', sampleRate: sr })
  assert.ok(b.excessDb > 4, `excess ${b.excessDb.toFixed(1)} dB with bursts`)
})

test('tracker: three seconds of speech with no pause do not leak into the noise', () => {
  // Syllables every 200 ms that never fall silent (they dip 20 dB, still far
  // over the noise) — narration's long phrases. The continuous minimum it
  // replaced climbed into them (measured +15 to +19 dB on a real clip); the
  // sliding one cannot rise inside its window.
  const n = SR * 8
  const x = noiseOf(n, () => 0.001)
  for (let i = 0; i < n; i++) {
    const t = i / SR
    if (t < 3 || t > 6) continue
    const env = 0.1 + 0.9 * Math.abs(Math.sin(Math.PI * t / 0.2))
    for (let h = 1; h <= 12; h++) x[i] += env * (0.08 / h) * Math.sin(2 * Math.PI * (140 + 10 * Math.sin(t * 3)) * h * t)
  }
  const ref = learnNoiseProfile(x.subarray(0, 3 * SR), { mode: 'all' })
  const rows = track(x)
  const end = at(rows, 5.9)
  assert.ok(end.db - ref.noiseDb < 3, `noise estimate ${(end.db - ref.noiseDb).toFixed(1)} dB over the true noise at the end of the phrase`)
})

import {
  profileWarning, noiseFrameColumns, PROFILE_EXCESS_WARN_DB, PROFILE_BAND_GAP_WARN_DB, PROFILE_GAP_WARN_DB,
} from '../../src/audio/dsp/spectralDenoise.js'
import { peakColumns, waveColumns } from '../../src/audio/renderer.js'

test('profileWarning: excess warns on both sources; the gaps only on AUTO', () => {
  const clean = { source: 'auto', excessDb: 0.2, worstGapDb: 22, gapDb: 28 }
  assert.equal(profileWarning(null), null)
  assert.equal(profileWarning(clean), null)
  assert.equal(profileWarning({ ...clean, excessDb: PROFILE_EXCESS_WARN_DB + 0.1 }), 'mixed')
  assert.equal(profileWarning({ ...clean, worstGapDb: PROFILE_BAND_GAP_WARN_DB - 1 }), 'close')
  assert.equal(profileWarning({ ...clean, gapDb: PROFILE_GAP_WARN_DB - 1 }), 'gap')
  // Excess outranks the gaps.
  assert.equal(profileWarning({ ...clean, excessDb: 9, worstGapDb: 3, gapDb: 3 }), 'mixed')
  // A selection is room tone by the user's word: its own (tiny) gaps say nothing.
  const sel = { source: 'selection', excessDb: 0.1, worstGapDb: 2, gapDb: 1 }
  assert.equal(profileWarning(sel), null)
  assert.equal(profileWarning({ ...sel, excessDb: 7 }), 'mixed')
  // A profile from before the measurement existed reads as clean.
  assert.equal(profileWarning({ source: 'auto', gapDb: 30 }), null)
  // AUTO found no steady stretch: its own message once the frames read as more than noise.
  // A fallback whose frames measure clean is no fault: the old rule, the live app's.
  assert.equal(profileWarning({ ...clean, fallback: true }), null)
  assert.equal(profileWarning({ ...clean, fallback: true, excessDb: 9 }), 'unsteady')
})

test('noiseFrameColumns: frames land in the column of their centre, across joined spans', () => {
  const sr = 44100, hop = 512, fft = 2048
  // One span covering [0, 10 s): a frame centred at 2.55 s is column 25 of 100.
  const f = Math.round((2.55 * sr - fft / 2) / hop)
  const one = noiseFrameColumns(Int32Array.of(f), [{ start: 0, end: 10 }], [10 * sr], 0, 10, sr, 100)
  assert.ok(one[25] > 0 && one.reduce((a, v, i) => a + (i === 25 ? 0 : v), 0) === 0)
  // Two 1 s spans sampled from [0, 100 s) at 10 s and 70 s: a frame early in
  // the SECOND span's samples belongs near 70 s, not just after 1 s.
  const spans = [{ start: 10, end: 11 }, { start: 70, end: 71 }]
  const g = Math.round((sr + 0.2 * sr - fft / 2) / hop) // 0.2 s into span 2
  const two = noiseFrameColumns(Int32Array.of(g), spans, [sr, sr], 0, 100, sr, 100)
  assert.ok(two[70] > 0, 'placed at 70 s')
  assert.equal(two[11], 0)
})

test('peakColumns: a segment starting mid-column reads none of the audio cut from before it', () => {
  const sr = 1000
  // A 10 s buffer: loud (0.9) for its first 5 s, quiet (0.01) after.
  const data = new Float32Array(10 * sr)
  for (let i = 0; i < data.length; i++) data[i] = i < 5 * sr ? 0.9 : 0.01
  const buf = { numberOfChannels: 1, length: data.length, getChannelData: () => data }
  // The timeline keeps only the quiet half, starting at 0.25 s of output
  // (after a 0.25 s silence segment) — mid-column for 4 columns over 5.25 s.
  const segs = [
    { sourceBufferId: null, sourceStart: 0, sourceEnd: 0.25, outputStart: 0, duration: 0.25 },
    { sourceBufferId: namedSource('b', buf), sourceStart: 5, sourceEnd: 10, outputStart: 0.25 },
  ]
  for (const caches of [new Map(), new Map([['b', { samplesPerPx: 8, channels: [peaksOf(data, 8)] }]])]) {
    const cols = peakColumns(segs, caches, sr, 5.25, 4)
    for (const v of cols) assert.ok(v < 0.02, `a column read ${v} — audio from before the segment`)
    assert.ok(cols[0] > 0.005, 'the segment\'s own first samples land in column 0')
  }
})

test('waveColumns: signed min / max per column over every channel, from the cache or raw, agreeing with peakColumns', () => {
  const sr = 1000
  // Channel 0 swings +0.5 in the first half, channel 1 −0.8 in the second.
  const a = new Float32Array(4 * sr), b = new Float32Array(4 * sr)
  for (let i = 0; i < a.length; i++) { a[i] = i < 2 * sr ? 0.5 : 0.1; b[i] = i < 2 * sr ? 0 : -0.8 }
  const buf = { numberOfChannels: 2, length: a.length, getChannelData: ch => (ch ? b : a) }
  const segs = [{ sourceBufferId: namedSource('b', buf), sourceStart: 0, sourceEnd: 4, outputStart: 0 }]
  const cached = new Map([['b', { samplesPerPx: 8, channels: [peaksOf(a, 8), peaksOf(b, 8)] }]])
  for (const caches of [new Map(), cached]) {
    const w = waveColumns(segs, caches, sr, 4, 2)
    assert.deepEqual(Array.from(w), [0, 0.5, -0.800000011920929, 0.10000000149011612])
    const p = peakColumns(segs, caches, sr, 4, 2)
    for (let c = 0; c < 2; c++) assert.equal(p[c], Math.max(-w[c * 2], w[c * 2 + 1]))
  }
  // Nothing to read: zeros, the right length.
  assert.deepEqual(Array.from(waveColumns([], new Map(), sr, 4, 3)), [0, 0, 0, 0, 0, 0])
})

function peaksOf(data, spp) {
  const n = Math.ceil(data.length / spp), out = new Float32Array(n * 2)
  for (let b = 0; b < n; b++) {
    let lo = Infinity, hi = -Infinity
    for (let j = b * spp; j < Math.min(data.length, (b + 1) * spp); j++) { lo = Math.min(lo, data[j]); hi = Math.max(hi, data[j]) }
    out[b * 2] = lo; out[b * 2 + 1] = hi
  }
  return out
}

test('adaptive kernel: a knob move keeps the tracked noise; dropping the seed and resetting forgets it', () => {
  const n = SR * 4
  const x = noiseOf(n, () => 0.01, 21)
  const k = new DenoiserKernel(SR)
  const seed = new Float32Array(k.binCount).fill(1e-9)
  k.setParams({ noiseMode: 'adaptive', profile: seed })
  const out = new Float32Array(n)
  for (let o = 0; o < n; o += 128) k.process([x.subarray(o, o + 128)], [out.subarray(o, o + 128)], 128)
  const tracked = powerToRmsDb(k.tracker.noise)
  assert.ok(tracked > powerToRmsDb(seed) + 10, 'the tracker moved off its seed')
  // A partial update (what effects/denoiser.js now sends for a knob) must not reseed.
  k.setParams({ reductionDb: 20 })
  assert.equal(powerToRmsDb(k.tracker.noise), tracked)
  // A file switch: the seed goes (no profile for the new file), then reset().
  k.setParams({ profile: null })
  assert.equal(k.seededWith, null)
  k.reset()
  assert.equal(k.tracker.started, false, 'tracks from nothing, not the old seed or estimate')
})

import { xiMinFor, XI_MIN } from '../../src/audio/dsp/spectralDenoise.js'

test('xiMin follows Reduction: unchanged where the old floor reached it, lower past it', () => {
  // Default Reduction 12 / Threshold +3: the old −25 dB.
  assert.equal(xiMinFor(10 ** (-12 / 20), 10 ** (3 / 10)), XI_MIN)
  const deep = xiMinFor(10 ** (-40 / 20), 10 ** (6 / 10))
  assert.ok(deep < XI_MIN / 100, `ξmin ${10 * Math.log10(deep)} dB`)
  // …and the median noise bin then gets a gain under the floor.
  assert.ok(lsaGain(deep, Math.LN2 / 10 ** (6 / 10)) < 10 ** (-40 / 20))
})

test('deep Reduction reaches deeper than the old ξmin allowed, the voice untouched', () => {
  const n = SR * 8
  const v = phrases(n)
  const nz = noise(n, 0.01, 7)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const { profile } = learnNoiseProfile(x)
  const L = DENOISER_LATENCY_SAMPLES
  const a = Math.round(5.9 * SR), b = Math.round(6.3 * SR)
  const c = Math.round(4.9 * SR), d = Math.round(5.5 * SR)
  const run = (p) => processDenoiserBuffer([x], SR, { profile, thresholdDb: 6, ...p }).channelData[0].subarray(L)
  const drop = y => rmsDb(x, a, b) - rmsDb(y, a, b)
  const oldY = run({ reductionDb: 40, xiRule: 'fixed' })
  const newY = run({ reductionDb: 40 })
  // Measured: 18.1 dB before, 31.1 now.
  assert.ok(drop(oldY) < 20, `old drop ${drop(oldY).toFixed(2)}`)
  assert.ok(drop(newY) > 28, `new drop ${drop(newY).toFixed(2)}`)
  assert.ok(Math.abs(rmsDb(x, c, d) - rmsDb(newY, c, d)) < 0.5)
  // Where the old floor was already reached the render is bit-identical.
  const same = run({ reductionDb: 12, thresholdDb: 3 })
  const sameOld = run({ reductionDb: 12, thresholdDb: 3, xiRule: 'fixed' })
  assert.deepEqual(same, sameOld)
})

import { noiseDropDb, cachedNoiseDropDb } from '../../src/audio/denoiserNoiseDrop.js'

test('noise floor readout: the measured drop, not the Reduction knob', () => {
  const p = (reductionDb, thresholdDb) => ({ reductionDb, thresholdDb, smoothing: 50 })
  // Measured: R40 / +6 36.1 dB, R40 / 0 33.8, R60 / 0 50.2 (Threshold 0 still falls short of the knob).
  // The probe's profile is AUTO's quietest steady noise, unbiased; under the
  // old quietest-10 % rule it read low and R40 / 0 measured 29.9.
  const deep = noiseDropDb(p(40, 6))
  assert.ok(deep > 33 && deep < 39, `R40 / +6: ${deep.toFixed(2)}`)
  const shallow = noiseDropDb(p(40, 0))
  assert.ok(shallow > 31 && shallow < 35.5, `R40 / 0: ${shallow.toFixed(2)}`)
  const def = noiseDropDb(p(12, 3))
  assert.ok(def > 8 && def < 12, `R12 / +3: ${def.toFixed(2)}`)
  assert.equal(cachedNoiseDropDb(p(40, 6)), deep)
})

test('over-subtraction: past Reduction 20 the knob sets the depth at the default Threshold, the voice kept', () => {
  assert.equal(overSubtractionFor(20), 1)
  assert.ok(Math.abs(overSubtractionFor(40) - 5) < 1e-12)
  const n = SR * 8
  const v = phrases(n)
  const nz = noise(n, 0.01, 7)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = v[i] + nz[i]
  const { profile } = learnNoiseProfile(x)
  const L = DENOISER_LATENCY_SAMPLES
  const a = Math.round(5.9 * SR), b = Math.round(6.3 * SR)
  const c = Math.round(4.9 * SR), d = Math.round(5.5 * SR)
  const run = (p) => processDenoiserBuffer([x], SR, { profile, thresholdDb: 3, smoothing: 50, ...p }).channelData[0].subarray(L)
  const drop = y => rmsDb(x, a, b) - rmsDb(y, a, b)
  const off = run({ reductionDb: 40, deepRule: 'off' })
  const on = run({ reductionDb: 40 })
  assert.ok(drop(off) < 27, `off ${drop(off).toFixed(2)}`)
  assert.ok(drop(on) > 31, `on ${drop(on).toFixed(2)}`)
  assert.ok(Math.abs(rmsDb(x, c, d) - rmsDb(on, c, d)) < 0.5)
  // Reduction 20 and under: bit-identical to the rule before it.
  assert.deepEqual(run({ reductionDb: 20 }), run({ reductionDb: 20, deepRule: 'off' }))
  // The readout follows the knob: more depth for every step past 20.
  const steps = [20, 25, 30, 40, 50, 60].map(r => noiseDropDb({ reductionDb: r, thresholdDb: 3, smoothing: 50 }))
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1] + 2, `steps ${steps.map(s => s.toFixed(1))}`)
})

import { selectionCheck, SELECTION_SPEECH_GAP_DB, SELECTION_LONG_S } from '../../src/audio/dsp/spectralDenoise.js'

test('selectionCheck: room tone passes, speech and long selections are flagged before Learn', () => {
  // The file: speech peaks near −6 dBFS in most columns, room tone at −55 between.
  const file = new Float32Array(144).map((_, i) => (i % 4 === 0 ? 0.0018 : 0.5))
  const room = new Float32Array(64).fill(0.0018)
  assert.equal(selectionCheck(room, file, 1.5), null)
  // A word inside the selection: a few loud columns.
  const word = room.slice(); for (let i = 20; i < 30; i++) word[i] = 0.45
  const sp = selectionCheck(word, file, 1.5)
  assert.equal(sp.kind, 'speech')
  assert.ok(sp.gapDb < SELECTION_SPEECH_GAP_DB)
  // One click (a single loud column) is not speech.
  const click = room.slice(); click[10] = 0.5
  assert.equal(selectionCheck(click, file, 1.5), null)
  // Long room tone: flagged as long; the whole file: speech wins.
  assert.equal(selectionCheck(room, file, SELECTION_LONG_S + 1).kind, 'long')
  assert.equal(selectionCheck(file, file, 60).kind, 'speech')
  // Nothing to read: no verdict.
  assert.equal(selectionCheck(null, file, 1), null)
})

test('AUTO takes the quietest STEADY noise, up to 2 s: a file with few pauses keeps the voice out', () => {
  // 6 s phrases with 0.7 s pauses, each phrase dying away into its pause over
  // ~250 ms, so under 8 % of the file is noise alone: the quietest 10 %
  // reached into the tails.
  const n = SR * 60
  const nz = noise(n, 0.003, 3)
  const x = Float32Array.from(nz)
  const period = 6.7, voiced = 6
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const u = t % period
    const env = u < voiced ? 1 : Math.exp(-(u - voiced) / 0.03)
    let v = 0
    for (let h = 1; h <= 20; h++) v += Math.sin(2 * Math.PI * 140 * h * t) / h
    x[i] += 0.15 * env * v
  }
  const clean = learnNoiseProfile(nz, { mode: 'all' })
  const p = learnNoiseProfile(x, { withFrames: true })
  assert.ok(p.ok && !p.fallback)
  assert.ok(p.frames <= Math.round(2 * SR / 512) && p.frames >= 100, `${p.frames} frames`)
  for (const f of p.chosenFrames) {
    const start = (f * 512) / SR % period, end = (f * 512 + 2048) / SR % period
    assert.ok(start >= voiced + 0.1 && end > start, `frame at ${(f * 512 / SR).toFixed(2)} s holds the voice or its tail`)
  }
  for (const h of [1, 3, 8]) {
    const k = Math.round(140 * h / SR * 2048)
    const off = 10 * Math.log10(p.profile[k] / clean.profile[k])
    assert.ok(Math.abs(off) < 2, `${140 * h} Hz: ${off.toFixed(1)} dB off the noise alone`)
  }
  assert.ok(p.excessDb < 1, `excess ${p.excessDb.toFixed(2)}`)
})

test('AUTO: no steady stretch anywhere falls back to the quietest share and says so', () => {
  // Noise whose level jumps 8 dB every 60 ms: never steady over 200 ms.
  const n = SR * 10
  const x = noise(n, 0.01, 5)
  for (let i = 0; i < n; i++) if (Math.floor(i / (SR * 0.06)) % 2) x[i] *= 2.5
  const p = learnNoiseProfile(x)
  assert.ok(p.ok && p.fallback)
  const steady = learnNoiseProfile(noise(n, 0.01, 5))
  assert.ok(steady.ok && !steady.fallback && steady.frames === Math.round(2 * SR / 512))
})

test('noiseFrameColumns: on a grid finer than a hop, consecutive frames mark every column between them', () => {
  const sr = 44100, hop = 512, fft = 2048
  // 2 s over 4096 columns (~0.5 ms each, ~24 to a hop): a run of 20 frames
  // is one unbroken run of lit columns.
  const frames = Int32Array.from({ length: 20 }, (_, i) => 40 + i)
  const cols = noiseFrameColumns(frames, [{ start: 0, end: 2 }], [2 * sr], 0, 2, sr, 4096)
  const lit = [...cols.keys()].filter(c => cols[c] > 0)
  assert.ok(lit.length > 400, `${lit.length} columns`)
  assert.equal(lit[lit.length - 1] - lit[0] + 1, lit.length, 'no gaps')
  const centre = (40 * hop + fft / 2) / sr
  assert.ok(Math.abs(lit[0] * 2 / 4096 - (centre - hop / sr / 2)) < 1e-3)
})

test('AUTO: a steady window never bridges a join between spans', () => {
  // Steady noise in 0.15 s pieces joined end to end: whole, it is all steady;
  // told where the joins are, no 0.2 s window avoids one, so it falls back.
  const n = SR * 6
  const x = noise(n, 0.01, 9)
  assert.ok(!learnNoiseProfile(x).fallback)
  const piece = Math.round(SR * 0.15)
  const joins = []
  for (let j = piece; j < n; j += piece) joins.push(j)
  const p = learnNoiseProfile(x, { joins })
  assert.ok(p.ok && p.fallback)
  // Pieces long enough for a window between joins still count as steady.
  const wide = []
  for (let j = SR; j < n; j += SR) wide.push(j)
  assert.ok(!learnNoiseProfile(x, { joins: wide }).fallback)
})

import { quietestSteadyFrames } from '../../src/audio/dsp/spectralDenoise.js'
import { namedSource } from '../helpers/sources.js'

test('AUTO: a pause too short for minFrames never lets a held vowel set the ceiling', () => {
  // 10 steady noise frames at −65 dBFS, then a long steady "vowel" at −24.
  const levels = []
  for (let f = 0; f < 30; f++) levels.push({ f, db: -65 })
  for (let f = 30; f < 60; f++) levels.push({ f, db: -40 }) // unsteady gap filler
  for (let f = 60; f < 200; f++) levels.push({ f, db: -24 })
  // Make the noise stretch yield only ~10 steady frames (half-width 9 → 30 − 18 = 12).
  for (let f = 30; f < 60; f++) levels[f].db = -40 + (f % 2 ? 6 : -6)
  const got = quietestSteadyFrames(levels, 200, { take: 172, minFrames: 16, halfWidth: 9 })
  assert.equal(got, null, 'falls back rather than learning the vowel')
  // With enough noise frames it learns the noise only.
  const ok = quietestSteadyFrames(levels, 200, { take: 172, minFrames: 8, halfWidth: 9 })
  assert.ok(ok.length >= 8 && ok.every(l => l.db === -65))
})

test('stereo stays in step through the mono blocks a stopped transport gets', () => {
  // Built mono, handed mono while stopped: a channel or detector that joined
  // or fell behind on another hop phase applied gains decided for another moment.
  const n = SR * 3
  const x = noiseOf(n, () => 0.05, 7)
  for (const mode of ['learned', 'adaptive']) {
    const k = new DenoiserKernel(SR)
    k.setParams({ noiseMode: mode })
    if (mode === 'learned') k.setProfile?.(null)
    const N = 128
    const block = (chs, src, at) => {
      const inp = Array.from({ length: chs }, () => (src ? src.subarray(at, at + N) : new Float32Array(N)))
      const out = Array.from({ length: chs }, () => new Float32Array(N))
      k.process(inp, out, N)
      return out
    }
    for (let i = 0; i < 7; i++) block(1, null, 0)
    let worst = 0
    for (const gap of [3, 5, 1]) {
      for (let at = 0; at + N <= n; at += N) {
        const [l, r] = block(2, x, at)
        for (let i = 0; i < N; i++) worst = Math.max(worst, Math.abs(l[i] - r[i]))
      }
      for (let i = 0; i < gap; i++) block(1, null, 0)
    }
    assert.ok(worst < 1e-9, `${mode}: channels ${worst.toExponential(2)} apart`)
  }
})

// ── Learning through the plugins ahead: only the stretches holding the pauses ──
import { quietWindows } from '../../src/audio/dsp/spectralDenoise.js'

test('quietWindows: a region no longer than a window is rendered whole', () => {
  const sr = 44100
  const w = quietWindows(Int32Array.of(10, 500), [{ start: 2, end: 22 }], [20 * sr], 2, 22, sr)
  assert.deepEqual(w, [{ start: 2, end: 22 }])
  assert.deepEqual(quietWindows(new Int32Array(0), [{ start: 0, end: 300 }], [300 * sr], 0, 300, sr), [])
})

test('quietWindows: takes the stretch holding the most chosen frames, and stops when it has enough', () => {
  const sr = 44100
  const hop = 512
  const frameAt = t => Math.round((t * sr - 1024) / hop)
  // A long pause round 100 s (60 frames) and a short one at 250 s (5 frames), in a 300 s file read whole.
  const frames = [...Array.from({ length: 60 }, (_, i) => frameAt(100) + i), ...Array.from({ length: 5 }, (_, i) => frameAt(250) + i)]
  const spans = [{ start: 0, end: 300 }]
  const one = quietWindows(Int32Array.from(frames), spans, [300 * sr], 0, 300, sr, { enoughFrames: 50 })
  assert.equal(one.length, 1)
  assert.ok(Math.abs(one[0].start - 99) < 0.05 && Math.abs(one[0].end - 129) < 0.05, JSON.stringify(one))
  // Asked for more than the first holds, it adds the next, in time order.
  const two = quietWindows(Int32Array.from(frames), spans, [300 * sr], 0, 300, sr, { enoughFrames: 65 })
  assert.equal(two.length, 2)
  assert.ok(two[0].start < two[1].start && Math.abs(two[1].start - 249) < 0.05)
  for (const w of two) assert.ok(w.start >= 0 && w.end <= 300)
})

test('quietWindows: maps frames through joined spans, clamps at the ends and never overlaps', () => {
  const sr = 48000
  const hop = 512
  // Twenty 30 s spans spread over an hour; a frame 1 s into span 19 (the last) and one 20 s into it.
  const spans = Array.from({ length: 20 }, (_, i) => ({ start: i * (3600 - 30) / 19, end: i * (3600 - 30) / 19 + 30 }))
  const lengths = spans.map(() => 30 * sr)
  const inLast = t => Math.round((19 * 30 * sr + t * sr - 1024) / hop)
  const w = quietWindows(Int32Array.of(inLast(1), inLast(20), inLast(29)), spans, lengths, 0, 3600, sr, { maxWindows: 3 })
  assert.equal(w.length, 1, 'one clamped window holds all three')
  assert.ok(w[0].end <= 3600 && Math.abs(w[0].start - 3570) < 0.05, JSON.stringify(w))
  // Two clusters 20 s apart: the second window is cut where the first ends.
  const mid = t => Math.round((t * sr - 1024) / hop)
  const frames = [...Array.from({ length: 30 }, (_, i) => mid(100) + i), ...Array.from({ length: 10 }, (_, i) => mid(135) + i)]
  const both = quietWindows(Int32Array.from(frames), [{ start: 0, end: 600 }], [600 * sr], 0, 600, sr)
  assert.equal(both.length, 2)
  assert.ok(both[0].end <= both[1].start + 1e-9, JSON.stringify(both))
})
