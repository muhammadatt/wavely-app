/**
 * Run with:  npm test
 *
 * VoxPressor stage 1 — the voice detector and the Peaks (1176) → Body (LA-2A)
 * core. Pins what the plugin adds beyond the two kernels it holds: the
 * sidechain hook that feeds them the detector, the bypasses that keep the
 * latency constant, the detector's shape, and the per-file solves that give
 * Peaks and Body their meaning.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slow } from '../slow.js'
import { narration } from '../helpers/narration.js'
import { LA2AKernel } from '../../src/audio/la2aProcessor.js'
import { FET1176Kernel } from '../../src/audio/fet1176Processor.js'
import {
  processVoxPressorBuffer, VOX_KERNEL_DEFAULTS, peaksTap, BODY_TAP, voxLatencySamples, PEAKS_INPUT_KNOB, VoxPressorKernel,
  peaksTiming, PEAKS_SPEEDS, peaksModeDriveDb,
} from '../../src/audio/voxPressorProcessor.js'
import { LinkedPeakLimiter } from '../../src/audio/dsp/peakLimiter.js'
import { releaseSecondsForDial } from '../../src/audio/fet1176Processor.js'
import {
  voiceDetectorSections, PLOSIVE_SHELF_DB, SIBILANCE_SHELF_DB,
} from '../../src/audio/dsp/voiceDetector.js'
import {
  measureVoxPressor, PEAKS_BODY_WARN_DB, measureVoxPressorExact,
} from '../../src/audio/voxPressorSolve.js'
import { magnitudeResponseDb } from '../../src/audio/dsp/biquad.js'
import { gatedRmsOfChannels, inputAlignDbFor } from '../../src/audio/dsp/inputAlign.js'
import {
  toKernelParams, VOX_DEFAULTS, peaksDriveDb, PEAKS_DRIVE_PER_STEP_DB, VOX_MEASURED_KEYS,
} from '../../src/audio/effects/voxPressorParams.js'

const SR = 44100
const db = v => 20 * Math.log10(v)

function peak(x) {
  let p = 0
  for (const v of x) p = Math.max(p, Math.abs(v))
  return p
}

function runKernel(kernel, x, sidechain) {
  const out = new Float32Array(x.length)
  for (let o = 0; o < x.length; o += 128) {
    const n = Math.min(128, x.length - o)
    kernel.process([x.subarray(o, o + n)], [out.subarray(o, o + n)], n,
      sidechain ? sidechain.subarray(o, o + n) : undefined)
  }
  return out
}

const speech = narration(SR, { seconds: 12, levelDb: -24 })

test('LA-2A: a sidechain equal to its own mono tap renders bit-identically', () => {
  const a = new LA2AKernel(SR)
  const b = new LA2AKernel(SR)
  a.setParams({ inputAlignDb: 8 })
  b.setParams({ inputAlignDb: 8 })
  const plain = runKernel(a, speech)
  const fed = runKernel(b, speech, speech)
  assert.deepEqual(fed, plain)
})

test('1176: a sidechain equal to its own mono tap renders bit-identically', () => {
  const a = new FET1176Kernel(SR)
  const b = new FET1176Kernel(SR)
  a.setParams({ ratio: '12', inputAlignDb: 6 })
  b.setParams({ ratio: '12', inputAlignDb: 6 })
  const plain = runKernel(a, speech)
  const fed = runKernel(b, speech, speech)
  assert.deepEqual(fed, plain)
})

test('a sidechain moves the gain, never the audio path', () => {
  // A silent detector means no reduction: the LA-2A then renders exactly what
  // it renders on input too quiet to reach its threshold.
  const quiet = new LA2AKernel(SR)
  quiet.setParams({ inputAlignDb: -60 })
  const silentSc = new LA2AKernel(SR)
  silentSc.setParams({ inputAlignDb: 8 })
  const ref = runKernel(quiet, speech)
  const out = runKernel(silentSc, speech, new Float32Array(speech.length))
  assert.deepEqual(out, ref)
})

test('both stages off is a pure delay of the constant latency, bit for bit', () => {
  const { channelData, latencySamples } = processVoxPressorBuffer([speech], SR, {
    peaksOn: false, bodyOn: false,
  })
  assert.equal(latencySamples, voxLatencySamples({}, SR))
  const y = channelData[0]
  for (let i = latencySamples; i < y.length; i++) {
    if (y[i] !== speech[i - latencySamples]) assert.fail(`sample ${i} differs`)
  }
})

test('the latency does not move when a stage is switched', () => {
  const lat = (p) => processVoxPressorBuffer([speech.subarray(0, 4096)], SR, p).latencySamples
  const all = lat({})
  assert.equal(lat({ peaksOn: false }), all)
  assert.equal(lat({ bodyOn: false }), all)
  assert.equal(lat({ peaksOn: false, bodyOn: false }), all)
})

test('voxLatencySamples matches the kernel, Body lookahead included', () => {
  for (const lookaheadMs of [0, 5, 20]) {
    for (const oversample of [true, false]) {
      const p = { bodyBench: { lookaheadMs }, oversample }
      const { latencySamples } = processVoxPressorBuffer([speech.subarray(0, 256)], SR, p)
      assert.equal(voxLatencySamples(p, SR), latencySamples, `${lookaheadMs} ms, oversample ${oversample}`)
      // And it does not move when the Body stage is switched off.
      const off = processVoxPressorBuffer([speech.subarray(0, 256)], SR, { ...p, bodyOn: false })
      assert.equal(off.latencySamples, latencySamples)
    }
  }
})

test('the stage limiter holds its ceiling with a GAIN, never reshaping a sample', () => {
  // A voice with transient spikes far over the ceiling: every output sample
  // must be the delayed input times one gain in (0, 1], the gain may move only
  // as fast as the smoother allows, and nothing may cross the ceiling.
  const x = narration(SR, { seconds: 4, levelDb: -20 }).slice()
  for (let k = 1; k < 8; k++) x[k * 20000] = k % 2 ? 0.95 : -0.95
  const T = 0.25 // exact in float32, so the bound is the stored one
  const lim = new LinkedPeakLimiter(SR)
  lim.setThreshold(T)
  const io = [x.slice()]
  lim.process(io, x.length)
  const y = io[0]
  const L = lim.latencySamples
  // A clipper also scales each sample by something in (0, 1]; what only a gain
  // envelope does is move SLOWLY: two cascaded boxcars of length L/2 + 1 on
  // values in [0, 1] change by at most 1 / (L/2 + 1) a sample.
  const maxStep = 1 / (lim.L + 1) + 1e-5
  let caught = 0
  let prev = null
  for (let i = L; i < x.length; i++) {
    assert.ok(Math.abs(y[i]) <= T, `sample ${i} over the ceiling: ${y[i]}`)
    const xi = x[i - L]
    if (Math.abs(xi) < 1e-3) { prev = null; continue }
    const g = y[i] / xi
    assert.ok(g > 0 && g <= 1 + 1e-6, `sample ${i}: gain ${g}`)
    if (prev !== null) assert.ok(Math.abs(g - prev) <= maxStep, `sample ${i}: gain stepped ${g - prev}`)
    if (g < 0.999) caught++
    prev = g
  }
  assert.ok(caught > 0)
  // With no ceiling it is a pure delay, bit for bit.
  const idle = new LinkedPeakLimiter(SR)
  const io2 = [x.slice()]
  idle.process(io2, x.length)
  for (let i = L; i < x.length; i++) {
    if (io2[0][i] !== x[i - L]) assert.fail(`idle sample ${i} differs`)
  }
})

test('stereo: an identical pair renders identically on both sides', () => {
  const x = speech.subarray(0, SR * 3)
  const { channelData } = processVoxPressorBuffer([x, x.slice()], SR, { peaksAlignDb: -6, bodyAlignDb: 8 })
  assert.deepEqual(channelData[1], channelData[0])
})

test('detector shape: the Body tap ducks plosives and sibilance, the Peaks tap neither', () => {
  const body = voiceDetectorSections(SR, { cornerHz: 70, ...BODY_TAP })
  const peaks = voiceDetectorSections(SR, { cornerHz: 70, ...peaksTap(VOX_KERNEL_DEFAULTS.peaksSibilance) })
  const f = [40, 100, 1000, 12000]
  const b = magnitudeResponseDb(body, f, SR)
  const p = magnitudeResponseDb(peaks, f, SR)
  // Below the corner: rolled off on both.
  assert.ok(b[0] < -6 && p[0] < -6)
  // A plosive's band: the Body tap sits well under the Peaks tap.
  assert.ok(p[1] - b[1] > 6, `100 Hz: peaks ${p[1].toFixed(2)} vs body ${b[1].toFixed(2)}`)
  assert.ok(p[1] > -3, 'the Peaks tap keeps a plosive audible to the 1176')
  // Vowels: untouched on both.
  assert.ok(Math.abs(b[2]) < 1 && Math.abs(p[2]) < 1)
  // Sibilance: the full shelf on Body; the 1176 hears it, so it can trim it.
  assert.ok(Math.abs(b[3] - SIBILANCE_SHELF_DB) < 1)
  assert.ok(Math.abs(p[3]) < 1, `12 kHz on the Peaks tap: ${p[3].toFixed(2)} dB`)
  assert.ok(PLOSIVE_SHELF_DB < 0)
})

/**
 * Six words, each opened by a "p": a 120 ms puff of low-passed noise (two
 * one-poles at 250 Hz), the broadband wind a plosive puts on a mic.
 */
function puffedPhrase(puffs, amp = 6) {
  let s = 7
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296
  const n = 4 * SR
  const x = new Float32Array(n)
  const c = 1 - Math.exp(-2 * Math.PI * 250 / SR)
  for (let w = 0; w < 6; w++) {
    const st = Math.round((0.5 + w * 0.6) * SR)
    for (let i = 0; i < 0.45 * SR; i++) {
      const t = i / SR
      let v = 0
      for (let k = 1; k <= 30; k++) {
        const f = k * 120
        v += Math.sin(2 * Math.PI * f * t + k) / (1 + ((f - 600) / 400) ** 2)
      }
      x[st + i] = 0.05 * v * Math.min(1, t / 0.02) * Math.exp(-2 * t)
    }
    let lp1 = 0
    let lp2 = 0
    for (let i = 0; i < 0.12 * SR; i++) {
      // Drawn whether or not it is rendered, so both variants share the voice.
      lp1 += (rnd() * 2 - 1 - lp1) * c
      lp2 += (lp1 - lp2) * c
      if (puffs) x[st - Math.round(0.03 * SR) + i] += amp * 0.4 * lp2 * Math.exp(-(i / SR) / 0.04)
    }
  }
  return x
}

test('plosives push the Body stage less than they push a plain LA-2A', () => {
  // ⚠ A MODEST CLAIM, AND THAT IS THE MEASUREMENT. The LA-2A kernel already
  // high-passes its own side-chain at 80 Hz and its detector is slow, so on
  // synthetic plosives even the plain compressor gains well under 1 dB of
  // average reduction from them (0.65 here, at 18 dB of drive offset). The
  // detector's shelf takes a third or more of that away. Whether real
  // plosives are worse than synthetic ones is for real recordings to say.
  const avg = (g) => g.reduce((a, b) => a + b, 0) / g.length
  const vox = x => avg(processVoxPressorBuffer([x], SR, {
    peaksOn: false, bodyAlignDb: 18, oversample: false,
  }, { meter: true }).bodyGr)
  const plain = (x) => {
    const k = new LA2AKernel(SR)
    k.setParams({ inputAlignDb: 18, oversample: false })
    const gr = []
    const out = new Float32Array(128)
    for (let o = 0; o + 128 <= x.length; o += 128) {
      k.process([x.subarray(o, o + 128)], [out], 128)
      gr.push(k.grDb)
    }
    return avg(gr)
  }
  const clean = puffedPhrase(false)
  const popped = puffedPhrase(true)
  const voxExtra = vox(popped) - vox(clean)
  const plainExtra = plain(popped) - plain(clean)
  assert.ok(voxExtra < 1, `VoxPressor Body: +${voxExtra.toFixed(2)} dB from plosives`)
  assert.ok(voxExtra < 0.8 * plainExtra,
    `VoxPressor +${voxExtra.toFixed(2)} dB against a plain LA-2A's +${plainExtra.toFixed(2)}`)
})

test('listen plays a detector instead of the output', () => {
  const x = speech.subarray(0, SR)
  const out = processVoxPressorBuffer([x], SR, { listen: 'body', oversample: false }).channelData[0]
  const normal = processVoxPressorBuffer([x], SR, { oversample: false }).channelData[0]
  assert.notDeepEqual(out, normal)
  // A plosive-ducked, sibilance-shelved copy of the voice: quieter, not silent.
  assert.ok(peak(out) > 0 && peak(out) < peak(x) * 1.5)
})

// ── Knobs and measurement ───────────────────────────────────────────────────

/**
 * What the app does: kernel params from the panel (knobs + the file's
 * alignment), then the measurement, with both limiters at the source peak.
 */
function measure(x, panel = {}, extra = {}) {
  const state = { ...VOX_DEFAULTS, alignDb: inputAlignDbFor([x], SR), cornerHz: 70, ...panel }
  const kp = toKernelParams(state)
  const r = measureVoxPressor([x], SR, { ...kp, ...extra })
  // As the app does: the measured values go back into the panel state and the
  // kernel params are derived again (stages that wait for a measurement start).
  const measured = {}
  for (const k of VOX_MEASURED_KEYS) if (k in r) measured[k] = r[k]
  return { kp, r, params: { ...toKernelParams({ ...state, ...measured }), ...extra, ...r } }
}

const LEVELS = [-34, -24, -14]
const atDefaults = LEVELS.map((levelDb) => {
  const x = narration(SR, { seconds: 12, levelDb })
  return { levelDb, x, ...measure(x) }
})

test('aligned knobs do the same at any recording level', () => {
  const [a, b, c] = atDefaults.map(s => s.r)
  for (const [lo, hi] of [[a, b], [b, c]]) {
    assert.ok(Math.abs(lo.peaksDb - hi.peaksDb) < 0.2, `peaks ${lo.peaksDb.toFixed(2)} vs ${hi.peaksDb.toFixed(2)}`)
    assert.ok(Math.abs(lo.bodyDb - hi.bodyDb) < 0.3, `body ${lo.bodyDb.toFixed(2)} vs ${hi.bodyDb.toFixed(2)}`)
    // ⚠ THE LA-2A STAGE'S MAKEUP IS NOT EXACTLY LEVEL-INVARIANT, AND THAT IS
    // THE LA-2A: its output valve is driven by absolute level by design, so a
    // hotter file shapes its loudest samples differently. The 1176 stage is
    // exact (next test).
    const total = q => q.bodyMakeupDb + q.makeupDb
    assert.ok(Math.abs(total(lo) - total(hi)) < 0.6,
      `LA-2A makeup ${total(lo).toFixed(2)} vs ${total(hi).toFixed(2)} dB across 10 dB of level`)
  }
  // And the defaults do something on narration.
  assert.ok(a.peaksDb > 1 && a.bodyDb > 1, `defaults: peaks ${a.peaksDb.toFixed(2)}, body ${a.bodyDb.toFixed(2)}`)
})

test('the 1176 stage\'s makeup is exactly level-invariant', slow, () => {
  const makeups = LEVELS.map(levelDb => measure(narration(SR, { seconds: 12, levelDb }), { body: 0 }).r.peaksMakeupDb)
  assert.ok(Math.max(...makeups) - Math.min(...makeups) < 0.02, makeups.map(m => m.toFixed(3)).join(' / '))
})

test('a light Peaks takes the peaks and barely touches the voice, at every speed', slow, () => {
  // ⚠ NOT AT THE DEFAULT. The Peaks scale is calibrated on the owner's two
  // clips (Peaks 3 ≈ 3 dB off their peaks, ≤ 0.04 dB of voice); this synthetic
  // narration is far peakier and gives up ~6 dB at 3.
  // ⚠ A SLOWER SPEED TOUCHES THE VOICE MORE — its release holds the gain down
  // after each peak — which is the price GENTLE pays for its lower ripple.
  // HARD (12:1): the limiter case. SOFT ships since November 2026 and takes
  // less off per step by design (its own test below).
  for (const { levelDb, x } of atDefaults) {
    const touched = {}
    for (const speed of ['fast', 'normal', 'gentle']) {
      const { r } = measure(x, { peaks: 0.5, body: 0, speed, peaksMode: 'hard' })
      assert.ok(r.peaksDb > 2, `${levelDb} ${speed}: only ${r.peaksDb.toFixed(2)} dB off the peaks`)
      assert.ok(r.peaksBodyDb < 1, `${levelDb} ${speed}: body touched ${r.peaksBodyDb.toFixed(2)} dB`)
      touched[speed] = r.peaksBodyDb
    }
    assert.ok(touched.fast < touched.normal && touched.normal < touched.gentle,
      `${levelDb}: ${JSON.stringify(touched)}`)
  }
})

test('Peaks is never capped: more takes more off, and its cost is reported', () => {
  // Warn, don't cap (owner's call): the knob goes where it is turned and the
  // readout says what it is costing the voice.
  const { x } = atDefaults[1]
  const runs = [1, 4, 8].map(v => measure(x, { peaks: v, body: 0 }).r)
  assert.ok(runs[0].peaksDb < runs[1].peaksDb && runs[1].peaksDb < runs[2].peaksDb,
    runs.map(r => r.peaksDb.toFixed(2)).join(' / '))
  assert.ok(runs[0].peaksBodyDb <= runs[1].peaksBodyDb && runs[1].peaksBodyDb <= runs[2].peaksBodyDb)
  assert.ok(runs[2].peaksBodyDb > PEAKS_BODY_WARN_DB,
    `voice touched ${runs[2].peaksBodyDb.toFixed(2)} dB at Peaks 8`)
})

test('the Body stage does not move when the Peaks makeup does', () => {
  // The LA-2A hears the 1176 stage's made-up output; its offset is taken net
  // of that makeup, so a makeup measurement landing never shifts the leveling.
  const x = atDefaults[1].x
  const kp = { ...atDefaults[1].kp, oversample: false }
  const gr = m => processVoxPressorBuffer([x], SR, { ...kp, peaksMakeupDb: m }, { meter: true }).bodyGr
  const a = gr(0)
  const b = gr(6)
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]))
  assert.ok(worst < 0.01, `Body reduction moved ${worst.toFixed(4)} dB with 6 dB of Peaks makeup`)
})

test('makeup restores the source peak, and the voice comes out louder', slow, () => {
  for (const { levelDb, x, params } of atDefaults) {
    const p = { ...params, peaksCeilingDb: db(peak(x)), bodyCeilingDb: db(peak(x)) }
    // Base rate: what was measured. The limiters hold the peak on the source's.
    const base = processVoxPressorBuffer([x], SR, { ...p, oversample: false }, { compensate: true }).channelData
    // ⚠ THE RESTORES ARE CHECKED BEFORE THE DE-ESSER: with SOFT shipping, the
    // loudest sample after Body can be an "s" on this peaky synthetic voice,
    // and the de-esser rightly takes up to ~0.8 dB off it (Peaks + Body alone
    // land on the source peak to 1e-5 dB at every level).
    const restored = processVoxPressorBuffer([x], SR, { ...p, oversample: false, deEssOn: false, parallelOn: false, density: 0 }, { compensate: true }).channelData
    const dPeak = db(peak(restored[0])) - db(peak(x))
    // ≤ 1e-5 dB: Density's anchor divides and multiplies back in float32.
    assert.ok(dPeak <= 1e-5 && dPeak > -0.3, `${levelDb}: peak moved ${dPeak.toExponential(2)} dB`)
    // What the compressors took off the peaks comes back as level.
    const gain = db(gatedRmsOfChannels(base, SR)) - db(gatedRmsOfChannels([x], SR))
    assert.ok(gain > 1, `${levelDb}: only ${gain.toFixed(2)} dB louder`)
    // The rendered (oversampled) path never exceeds the source peak.
    const out = processVoxPressorBuffer([x], SR, p).channelData[0]
    assert.ok(db(peak(out)) - db(peak(x)) <= 1e-5,
      `${levelDb}: peak ${db(peak(x)).toFixed(4)} → ${db(peak(out)).toFixed(4)}`)
  }
})

test('the exact whole-region pass reproduces a whole-region measurement', () => {
  // Apply re-measures the per-stage restores this way when the region outgrew
  // the measurement's window; on a region measured whole, the two must agree.
  const { x, params } = atDefaults[1]
  const exact = measureVoxPressorExact([x], SR, params, params.peaksCeilingDb)
  for (const k of ['peaksMakeupDb', 'peaksCeilingDb', 'peaksRestoreDb', 'bodyCeilingDb', 'makeupDb']) {
    assert.ok(Math.abs(exact[k] - params[k]) < 1e-6, `${k}: ${exact[k]} vs ${params[k]}`)
  }
})

test('knobs at 0 switch the stages off', () => {
  const { kp, r } = measure(speech, { peaks: 0, body: 0 })
  assert.equal(kp.peaksOn, false)
  assert.equal(kp.bodyOn, false)
  assert.ok(Math.abs(r.makeupDb) < 1e-9 && Math.abs(r.peaksMakeupDb) < 1e-9)
})

test('a stage is bypassed until the file is aligned, not run uncalibrated', () => {
  const unaligned = toKernelParams({ ...VOX_DEFAULTS })
  assert.equal(unaligned.peaksOn, false)
  assert.equal(unaligned.bodyOn, false)
  // And so the kernel renders a pure delay until the alignment lands.
  const { channelData, latencySamples } = processVoxPressorBuffer([speech], SR, unaligned)
  for (let i = latencySamples; i < speech.length; i++) {
    if (channelData[0][i] !== speech[i - latencySamples]) assert.fail(`sample ${i} differs`)
  }
  const aligned = toKernelParams({ ...VOX_DEFAULTS, alignDb: 3 })
  assert.equal(aligned.peaksOn, true)
  assert.equal(aligned.bodyOn, true)
  assert.equal(aligned.peaksInput, PEAKS_INPUT_KNOB)
  assert.ok(Math.abs(aligned.bodyPeakReduction - 57.2) < 1e-9, `PR ${aligned.bodyPeakReduction}`)
})

test('the Peaks scale is linear in detector drive, Peaks 0 its first catch', slow, () => {
  // The knob adds `PEAKS_DRIVE_PER_STEP_DB` of detector drive a step, on top
  // of the file's alignment; at 12:1 that is ~0.9 dB off the peaks a dB.
  const kp = v => toKernelParams({ ...VOX_DEFAULTS, peaks: v, alignDb: 2 })
  assert.ok(Math.abs((kp(5).peaksAlignDb - kp(3).peaksAlignDb) - 2 * PEAKS_DRIVE_PER_STEP_DB) < 1e-9)
  assert.ok(Math.abs(kp(3).peaksAlignDb - (2 + peaksDriveDb(3))) < 1e-9)
  assert.equal(kp(3).bodyAlignDb, 2)
  const { x } = atDefaults[1]
  const steps = [4, 6, 8].map(v => measure(x, { peaks: v, body: 0 }).r.peaksDb)
  const perStep = [(steps[1] - steps[0]) / 2, (steps[2] - steps[1]) / 2]
  for (const d of perStep) assert.ok(d > 0.8 && d < 1.2, `${d.toFixed(2)} dB off the peaks per step`)
})

test('SPEED AUTO sets the release from the voice\'s pitch, inside GENTLE..FAST', () => {
  const rel = f0 => releaseSecondsForDial(peaksTiming('auto', f0).release)
  // Sixteen pitch periods: a low voice gets a slower release than a high one.
  assert.ok(Math.abs(rel(100) - 0.16) < 0.002, `${rel(100)} s at 100 Hz`)
  assert.ok(rel(70) > rel(140) && rel(140) > rel(200))
  // Never slower than GENTLE, never faster than FAST.
  assert.equal(peaksTiming('auto', 20).release, PEAKS_SPEEDS.gentle.release)
  assert.equal(peaksTiming('auto', 2000).release, PEAKS_SPEEDS.fast.release)
  // Unmeasured: NORMAL. Fixed speeds ignore the pitch.
  assert.deepEqual(peaksTiming('auto', null), { ...PEAKS_SPEEDS.normal })
  assert.deepEqual(peaksTiming('fast', 70), { ...PEAKS_SPEEDS.fast })
})

test('the measurement reports the voice\'s F0 and a gain ripple that falls with a slower speed', () => {
  const { x } = atDefaults[1]
  const at = speed => measure(x, { body: 0, speed }, { cornerHz: undefined }).r
  const fast = at('fast')
  const gentle = at('gentle')
  assert.ok(fast.voiceF0Hz > 60 && fast.voiceF0Hz < 400, `F0 ${fast.voiceF0Hz}`)
  assert.ok(Number.isFinite(fast.peaksRippleDb) && Number.isFinite(gentle.peaksRippleDb))
  assert.ok(gentle.peaksRippleDb < fast.peaksRippleDb - 1,
    `ripple ${gentle.peaksRippleDb.toFixed(1)} (gentle) vs ${fast.peaksRippleDb.toFixed(1)} (fast)`)
})

// ── De-ess, Parallel, Density ───────────────────────────────────────────────

function hfEnergyDb(chs, hz = 5000) {
  // Two-pole high-passed energy, a plain sibilance proxy.
  let e = 0
  for (const x of chs) {
    const c = Math.exp(-2 * Math.PI * hz / SR)
    let y1 = 0
    let x1 = 0
    let z1 = 0
    let w1 = 0
    for (let i = 0; i < x.length; i++) {
      const y = c * (y1 + x[i] - x1)
      x1 = x[i]
      y1 = y
      const z = c * (z1 + y - w1)
      w1 = y
      z1 = z
      e += z * z
    }
  }
  return 10 * Math.log10(e)
}

test('the measurement solves the stages after Body on what each hears', () => {
  const { r } = measure(atDefaults[1].x)
  assert.ok(Number.isFinite(r.deEssLevelOffsetDb), 'de-ess level offset')
  assert.ok(Number.isFinite(r.parallelAlignDb), 'parallel alignment')
  assert.ok(Number.isFinite(r.parallelMakeupDb), 'parallel makeup')
  assert.ok(Number.isFinite(r.sourcePeakDb))
  // The makeup is solved on the blend, so it moves with the Mix.
  const heavier = measure(atDefaults[1].x, { parallel: 80 }).r
  assert.notEqual(heavier.parallelMakeupDb, r.parallelMakeupDb)
  // Parallel 0 measures nothing for it.
  const off = measure(atDefaults[1].x, { parallel: 0 }).r
  assert.equal(off.parallelAlignDb, null)
  assert.equal(off.parallelMakeupDb, null)
})

test('each later stage does its job and none of them raises the source peak', slow, () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const sourcePeak = peak(x)
  const render = (panel) => {
    // The Parallel figures below are the 1176's, with no de-esser on the copy.
    const { params } = measure(x, { peaks: 3, body: 4.75, deEss: 0, parallel: 0, density: 0, parallelComp: '1176', parallelDeEss: 0, ...panel })
    return processVoxPressorBuffer([x], SR, params, { compensate: true }).channelData
  }
  const dry = render({})
  // De-ess takes the top end down.
  const deEssed = render({ deEss: 80 })
  assert.ok(hfEnergyDb(deEssed) < hfEnergyDb(dry) - 0.5,
    `>5 kHz ${hfEnergyDb(dry).toFixed(2)} → ${hfEnergyDb(deEssed).toFixed(2)} dB`)
  // Parallel raises what sits under the peaks: the fast copy's makeup is held
  // to the blend's 99.9th percentile (the LA-2A mix law), so the level rises.
  // ⚠ Scheps Parallel, which this replaced, was level-FLAT here (|Δ| < 1 dB,
  // slightly negative): its opto copy was barely denser than the dry.
  const par = render({ parallel: 60 })
  const parGain = db(gatedRmsOfChannels(par, SR)) - db(gatedRmsOfChannels(dry, SR))
  assert.ok(parGain > 0.3, `Parallel: only ${parGain.toFixed(2)} dB louder`)
  // ⚠ AND IT MUST NOT UNDO THE DE-ESSER: its detector hears sibilance shelved
  // up, so the "s" is compressed in the copy like a vowel instead of lifted by
  // the copy's makeup. On this narration the top end then rises well under the
  // level (−1.57 dB at +2.66); with a plain detector it rose WITH it (+2.98 at
  // +3.01) — on the owner's "Messy and Bright" it rose past it.
  const hfGain = hfEnergyDb(par) - hfEnergyDb(dry)
  assert.ok(hfGain < parGain - 1.5, `Parallel: >5 kHz +${hfGain.toFixed(2)} dB at +${parGain.toFixed(2)} of level`)
  // Its peak restore puts the blend's peak back on the source's.
  assert.ok(db(peak(par[0])) - db(sourcePeak) > -0.1, `Parallel peak ${(db(peak(par[0])) - db(sourcePeak)).toFixed(2)} dB`)
  const den = render({ density: 60 })
  const denGain = db(gatedRmsOfChannels(den, SR)) - db(gatedRmsOfChannels(dry, SR))
  assert.ok(denGain > 0.3, `Density: only ${denGain.toFixed(2)} dB louder`)
  for (const [name, out] of [['parallel', par], ['density', den], ['all', render({ deEss: 40, parallel: 60, density: 60 })]]) {
    assert.ok(db(peak(out[0])) - db(sourcePeak) <= 1e-5,
      `${name}: peak ${db(peak(out[0])).toFixed(4)} over ${db(sourcePeak).toFixed(4)}`)
  }
})

test('Density holds the source peak even where samples hide inter-sample peaks', () => {
  // Broadband noise: its samples hide inter-sample peaks over the sample peak.
  // Anchored at the SAMPLE peak, the Inflator's oversampled curve meets them
  // over full scale, clips them there, and its downsampler rings back over —
  // 1.71 dB without the last limiter (0.43 on synthetic narration with
  // sibilants, 0.18 on the owner's "Messy and Bright"). That is its job.
  const n = SR
  const x = new Float32Array(n)
  let seed = 1
  for (let i = 0; i < n; i++) x[i] = ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 0.6
  const srcPeakDb = db(peak(x))
  const out = processVoxPressorBuffer([x], SR, {
    peaksOn: false, bodyOn: false, density: 1, sourcePeakDb: srcPeakDb,
  }, { compensate: true }).channelData[0]
  assert.ok(db(peak(out)) - srcPeakDb <= 1e-5, `peak ${(db(peak(out)) - srcPeakDb).toFixed(3)} dB over the source`)
  // And without the anchor nothing runs: a pure delay.
  const off = processVoxPressorBuffer([x], SR, { peaksOn: false, bodyOn: false, density: 1 }, { compensate: true }).channelData[0]
  for (let i = 0; i < n; i++) if (off[i] !== x[i]) assert.fail(`sample ${i} differs`)
})

test('Parallel waits for its measurement; Density waits for its anchor', () => {
  const unmeasured = toKernelParams({ ...VOX_DEFAULTS, alignDb: 0 })
  assert.equal(unmeasured.parallelOn, false)
  assert.equal(unmeasured.deEssOn, true)
  assert.equal(unmeasured.sourcePeakDb, null)
  const halfMeasured = toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, parallelAlignDb: 2 })
  assert.equal(halfMeasured.parallelOn, false)
  const measured = toKernelParams({
    ...VOX_DEFAULTS, alignDb: 0, parallelAlignDb: 2, parallelMakeupDb: -6, sourcePeakDb: -3,
  })
  assert.equal(measured.parallelOn, true)
  assert.equal(measured.sourcePeakDb, -3)
})

test('Peaks trims a sibilant spike instead of letting it set the makeup', () => {
  // The owner's "Messy and Bright" failure, synthetic: a voice with one bright
  // "s" spike well above every voiced peak. With the 1176 deaf to sibilance the
  // spike passed untouched and the peak-restoring makeup was pinned to it.
  const x = narration(SR, { seconds: 12, levelDb: -24, sibilants: false }).slice()
  let s = 3
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296
  let vPeak = 0
  for (const v of x) vPeak = Math.max(vPeak, Math.abs(v))
  const at = Math.round(6.05 * SR)
  let prev = 0
  for (let i = 0; i < Math.round(0.08 * SR); i++) {
    const w = rnd() * 2 - 1
    x[at + i] += 2.2 * vPeak * Math.sin(Math.PI * i / (0.08 * SR)) * (w - prev)
    prev = w
  }
  const gain = (sib) => {
    // The Peaks stage alone: the parallel 1176 hears sibilance on purpose and
    // restores its own peak, which would hide the difference measured here.
    const { params } = measure(x, { body: 0, deEss: 0, parallel: 0, density: 0 }, { peaksSibilance: sib })
    const out = processVoxPressorBuffer([x], SR, { ...params, oversample: false }).channelData
    return db(gatedRmsOfChannels(out, SR)) - db(gatedRmsOfChannels([x], SR))
  }
  const deaf = gain(true)
  const hearing = gain(false)
  assert.ok(hearing > deaf + 1, `hearing sibilance ${hearing.toFixed(2)} dB vs deaf ${deaf.toFixed(2)} dB`)
  assert.ok(hearing > 1, `the default Peaks should make the voice louder: ${hearing.toFixed(2)} dB`)
})

test('a lone click in silence still measures (its 99.9th percentile is zero)', () => {
  // The LA-2A's makeup plan renders nothing when the input's percentile is
  // zero; the measurement used to read the meter of a render that never ran.
  const x = new Float32Array(SR * 4)
  for (let i = 0; i < 40; i++) x[2 * SR + i] = 0.5 * Math.sin(Math.PI * i / 40)
  const { r } = measure(x, { peaks: 0 })
  assert.equal(r.bodyMakeupDb, 0)
  assert.ok(Number.isFinite(r.bodyDb))
  assert.ok(Number.isFinite(r.makeupDb))
})

test('the Peaks / Body renders ignore a stale source peak', () => {
  // The parallel limiter holds `sourcePeakDb` whether Parallel is on or not,
  // so a previous region's (lower) peak used to limit the makeup renders.
  const x = speech.slice()
  const kp = toKernelParams({ ...VOX_DEFAULTS, alignDb: inputAlignDbFor([x], SR), cornerHz: 70 })
  const fresh = measureVoxPressor([x], SR, kp)
  const stale = measureVoxPressor([x], SR, { ...kp, sourcePeakDb: db(peak(x)) - 12 })
  for (const k of ['peaksMakeupDb', 'bodyMakeupDb', 'makeupDb', 'peaksDb', 'bodyDb']) {
    assert.equal(stale[k], fresh[k], k)
  }
})

test('an unmeasurable corner is sent as null, so a merging kernel resets to its default', () => {
  assert.equal(toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, cornerHz: null }).cornerHz, null)
  assert.equal(toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, cornerHz: 95 }).cornerHz, 95)
})

test('BENCH: the parallel LA-2A swaps in with the same latency, measures, and holds the peak', () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const sourcePeakDb = db(peak(x))
  const lat = {}
  for (const comp of ['1176', 'la2a']) {
    const kp = toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, parallelComp: comp, parallelAlignDb: 0, parallelMakeupDb: 0 })
    assert.equal(kp.parallelComp, comp)
    const k = new VoxPressorKernel(SR)
    k.setParams(kp)
    assert.equal(voxLatencySamples(kp, SR), k.latencySamples, comp)
    lat[comp] = k.latencySamples
  }
  assert.equal(lat['1176'], lat.la2a, 'switching moved the audio')
  const { r, params } = measure(x, { parallel: 60, parallelComp: 'la2a' })
  assert.ok(Number.isFinite(r.parallelMakeupDb) && Number.isFinite(r.parallelRestoreDb), 'LA-2A parallel measured')
  const out = processVoxPressorBuffer([x], SR, params, { compensate: true }).channelData
  assert.ok(db(peak(out[0])) - sourcePeakDb <= 1e-5, `LA-2A parallel: peak ${(db(peak(out[0])) - sourcePeakDb).toFixed(4)} dB over`)
})

test('the Parallel LA-2A renders as an LA Vintage 2A slot after VoxPressor (owner: keep them consistent)', slow, async () => {
  const { computeAutoMakeupPlan } = await import('../../src/audio/la2aProcessor.js')
  const { toKernelParams: la2aKp, LA2A_DEFAULTS } = await import('../../src/audio/effects/la2aParams.js')
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const align = inputAlignDbFor([x], SR)
  // Body lookahead 0: at the shipping 5 ms the two makeups (two solvers, each
  // stopping inside 0.05 dB) land 0.04 dB apart on this narration, which reads
  // −52.6 dB here; the test is about the Parallel stage, not solver tolerance.
  const render = (panel) => {
    const { params } = measure(x, { density: 0, bodyLookaheadMs: 0, ...panel })
    return processVoxPressorBuffer([x], SR, params, { compensate: true }).channelData[0]
  }
  const core = render({ parallel: 0 })
  // The slot as its preview runs: PR 50 / Mix 50, aligned on the unprocessed
  // file, its percentile makeup and sized ceiling at the source peak.
  const base = la2aKp({ ...LA2A_DEFAULTS, peakReduction: 50, mix: 0.5, inputAlignDb: align })
  const plan = computeAutoMakeupPlan([core], SR, base, { reference: 'percentile' })
  const k = new LA2AKernel(SR)
  k.setParams({ ...base, gainDb: plan.makeupDb, ceilingDb: db(peak(x)), ceilingKneeDb: plan.ceilingKneeDb })
  const slot = runKernel(k, Float32Array.from({ length: core.length + k.latencySamples }, (_, i) => core[i] ?? 0))
    .subarray(k.latencySamples)
  // The slot has no de-esser of its own, so the copy's is off here.
  // Drive 3 = 0 dB: the copy at the slot's own Peak Reduction 50.
  const vox = render({ parallel: 50, parallelComp: 'la2a', parallelDeEss: 0, parallelDrive: 3 })
  let e = 0
  let d = 0
  for (let i = 0; i < core.length; i++) { e += slot[i] ** 2; d += (slot[i] - vox[i]) ** 2 }
  const diffDb = 10 * Math.log10(d / e)
  // −75 to −81 dB on the owner's clips; the lookahead limiter this replaced
  // put them −32.5 dB apart.
  assert.ok(diffDb < -55, `VoxPressor's LA-2A vs the slot: ${diffDb.toFixed(1)} dB re signal`)
})

test('BENCH: the Parallel de-esser takes the copy\'s top end down, leaves the level, holds the peak', slow, () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const sourcePeakDb = db(peak(x))
  for (const parallelComp of ['1176', 'la2a']) {
    const render = (panel) => {
      const { r, params } = measure(x, { peaks: 3, body: 4.75, deEss: 0, parallel: 60, density: 0, parallelComp, ...panel })
      assert.ok(Number.isFinite(r.parallelMakeupDb), `${parallelComp}: measured`)
      return processVoxPressorBuffer([x], SR, params, { compensate: true }).channelData
    }
    const plain = render({ parallelDeEss: 0 })
    const deEssed = render({ parallelDeEss: 50 })
    const hf = hfEnergyDb(deEssed) - hfEnergyDb(plain)
    const level = db(gatedRmsOfChannels(deEssed, SR)) - db(gatedRmsOfChannels(plain, SR))
    assert.ok(hf < -1, `${parallelComp}: >5 kHz only ${hf.toFixed(2)} dB`)
    assert.ok(Math.abs(level) < 0.3, `${parallelComp}: level moved ${level.toFixed(2)} dB`)
    assert.ok(db(peak(deEssed[0])) - sourcePeakDb <= 1e-5,
      `${parallelComp}: peak ${(db(peak(deEssed[0])) - sourcePeakDb).toFixed(4)} dB over`)
  }
})

test('a Parallel move re-solves only Parallel: cached upstream, same answer as cold', slow, async () => {
  const { clearVoxPressorMeasureCache } = await import('../../src/audio/voxPressorSolve.js')
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const cold = (panel) => {
    clearVoxPressorMeasureCache()
    return measure(x, panel).r
  }
  const a = cold({ parallel: 30 })
  const coldB = cold({ parallel: 70 })
  // Warm: measure at 30, then move only Parallel.
  clearVoxPressorMeasureCache()
  measure(x, { parallel: 30 })
  const t0 = Date.now()
  const warmB = measure(x, { parallel: 70 }).r
  const warmMs = Date.now() - t0
  assert.deepEqual(warmB, coldB)
  assert.notEqual(warmB.parallelMakeupDb, a.parallelMakeupDb)
  // The compressor and its de-esser are Parallel-only too.
  for (const panel of [{ parallelComp: '1176' }, { parallelDeEss: 60 }, { parallelDeEssMode: 'shelf' }]) {
    const w = measure(x, { parallel: 70, ...panel }).r
    assert.deepEqual(w, cold({ parallel: 70, ...panel }), JSON.stringify(panel))
  }
  // An upstream knob is NOT cached past: a different Body re-measures everything.
  measure(x, { parallel: 70 })
  const body = measure(x, { parallel: 70, body: 8 }).r
  assert.deepEqual(body, cold({ parallel: 70, body: 8 }))
  assert.notEqual(body.bodyMakeupDb, coldB.bodyMakeupDb)
  // And so does different audio of the same length.
  const y = narration(SR, { seconds: 12, levelDb: -18 })
  measure(x, { parallel: 70 })
  const other = measureVoxPressor([y], SR, { ...measure(y, { parallel: 70 }).kp }).sourcePeakDb
  assert.notEqual(other, coldB.sourcePeakDb)
  assert.ok(warmMs < 2000, `warm Parallel move took ${warmMs} ms`)
})

test('De-ess Split: shares the Amount between the Duck and the EQ, 33 = the De-Esser\'s default', async () => {
  const { toKernelParams: deEsserKernel, DE_ESSER_DEFAULTS, splitAmount } = await import('../../src/audio/deEsserParams.js')
  assert.equal(VOX_DEFAULTS.deEssSplit, 33)
  const at = split => toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, deEss: 60, deEssSplit: split }).deEss
  for (const s of [0, 33, 100]) {
    const { duck, amount } = splitAmount(60, s)
    const w = deEsserKernel({ ...DE_ESSER_DEFAULTS, mode: 'dynamic', duck, amount })
    const got = at(s)
    assert.equal(got.duck, w.duck, `duck at split ${s}`)
    assert.equal(got.amount, w.amount, `EQ amount at split ${s}`)
  }
  assert.equal(at(0).amount, 0)
  assert.equal(at(100).duck, 0)
  // Absent = the old pinned 33.
  const legacy = toKernelParams({ ...VOX_DEFAULTS, alignDb: 0, deEss: 60, deEssSplit: undefined }).deEss
  assert.deepEqual(legacy, at(33))
})

test('Peaks guide: target takes the gap off the peaks, touch first lowers the voice (0.05 dB), warn 0.5 dB, cached per region', async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  const x = narration(SR, { seconds: 12, levelDb: -22 })
  const alignDb = inputAlignDbFor([x], SR)
  const kpAt = peaks => toKernelParams({ ...VOX_DEFAULTS, peaks, body: 0, deEss: 0, parallel: 0, density: 0, alignDb })
  S.clearVoxPressorMeasureCache()
  const withGuide = { ...kpAt(3), peaksGuideRangeDb: P.peaksGuideRangeDb() }
  const r = S.measureVoxPressor([x], SR, withGuide)
  // The measurement no longer carries it: the panel asks for the guides next.
  assert.equal(r.peaksGuide, undefined)
  const gr = S.measureVoxPressorGuides([x], SR, withGuide)
  const g = P.peaksGuideKnobs(gr.peaksGuide)
  assert.ok(g && g.gapDb > 1, `gap ${g?.gapDb}`)
  assert.ok(gr.peaksGuide.renders <= S.PEAKS_GUIDE_MAX_RENDERS)
  assert.ok(g.target > 0 && g.target < P.PEAKS_MAX, `target ${g.target}`)
  // The knobs do what the guide says.
  const atTarget = S.measureVoxPressor([x], SR, kpAt(g.target))
  assert.ok(Math.abs(atTarget.peaksDb - g.gapDb) < 0.2, `at target: ${atTarget.peaksDb} vs gap ${g.gapDb}`)
  // The amber edge: the first touch of the voice.
  assert.ok(g.touch <= g.warn, `touch ${g.touch} after warn ${g.warn}`)
  if (g.touch > 0 && g.touch < P.PEAKS_MAX) {
    const atTouch = S.measureVoxPressor([x], SR, kpAt(g.touch))
    assert.ok(Math.abs(atTouch.peaksBodyDb - S.PEAKS_BODY_TOUCH_DB) < 0.04, `at touch: voice ${atTouch.peaksBodyDb}`)
  }
  if (g.warn < P.PEAKS_MAX) {
    const atWarn = S.measureVoxPressor([x], SR, kpAt(g.warn))
    assert.ok(Math.abs(atWarn.peaksBodyDb - S.PEAKS_BODY_WARN_DB) < 0.1, `at warn: voice ${atWarn.peaksBodyDb}`)
  }
  // The guide does not move with the knob (cached: no renders), nor change the rest.
  const again = S.measureVoxPressorGuides([x], SR, { ...kpAt(7), peaksGuideRangeDb: P.peaksGuideRangeDb() })
  assert.deepEqual(again.peaksGuide, gr.peaksGuide)
  const plain = S.measureVoxPressor([x], SR, kpAt(3))
  assert.equal(S.measureVoxPressorGuides([x], SR, kpAt(3)).peaksGuide, undefined)
  for (const k of VOX_MEASURED_KEYS) assert.deepEqual(plain[k], r[k], k)
  // A cold search from another knob lands within the search's own tolerance:
  // each answer is within PEAKS_GUIDE_TOL_DB (0.1 dB) of the gap, ~0.1 of a
  // knob step at ~0.9 dB off the peaks per dB of drive and 1.13 dB per step,
  // so two searches from different seeds can sit up to ~0.2 apart.
  S.clearVoxPressorMeasureCache()
  // Cold: the guides measure the Peaks → Body half themselves when no measurement came first.
  const cold = P.peaksGuideKnobs(S.measureVoxPressorGuides([x], SR, { ...kpAt(9), peaksGuideRangeDb: P.peaksGuideRangeDb() }).peaksGuide)
  assert.ok(Math.abs(cold.target - g.target) < 0.25, `${cold.target} vs ${g.target}`)
})

test('Guide search: a goal that starts flat is still reached within the budget', async () => {
  // A quiet voice's "voice touched" figure: ~0.003 dB per dB at the bottom of
  // the travel, crossing 0.05 dB near drive 2.9 of [−3.3, 8]. The 0.3 dB/dB
  // slope floor alone crawled 0.17 dB a render and returned null (all green).
  const S = await import('../../src/audio/voxPressorSolve.js')
  const f = d => 2e-4 * Math.exp(0.9 * (d + 3.3))
  const goal = 0.05
  const points = []
  let renders = 0
  const at = d => { renders++; points.push({ driveDb: d, v: f(d) }) }
  at(0.257)
  const d = S.findDrive(at, points, q => q.v, goal, 0.02, -3.3, 8, () => 10 - renders)
  assert.ok(d !== null, 'not reached')
  assert.ok(Math.abs(f(d) - goal) <= 0.02, `${d}: ${f(d)}`)
  assert.ok(renders <= 10, `${renders} renders`)
  // On ln f (the guide's `log` mode, for this exponential figure) it lands in fewer.
  const logPoints = []
  let logRenders = 0
  const logAt = x => { logRenders++; logPoints.push({ driveDb: x, v: f(x) }) }
  logAt(0.257)
  const dl = S.findDrive(logAt, logPoints, q => q.v, goal, 0.02, -3.3, 8, () => 10 - logRenders, { log: true })
  assert.ok(dl !== null && Math.abs(f(dl) - goal) <= 0.02, `${dl}: ${f(dl)}`)
  assert.ok(logRenders < renders, `log ${logRenders} vs linear ${renders}`)
})

test('Peaks guide: knob mapping inverts the drive law and clamps to the travel', async () => {
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  for (const k of [0, 2.5, 10]) assert.ok(Math.abs(P.peaksKnobForDriveDb(P.peaksDriveDb(k)) - k) < 1e-12)
  const g = P.peaksGuideKnobs({ gapDb: 4, targetDriveDb: P.peaksDriveDb(3), warnDriveDb: null })
  assert.ok(Math.abs(g.target - 3) < 1e-12)
  assert.equal(g.warn, P.PEAKS_MAX)
  assert.equal(P.peaksGuideKnobs(null), null)
  assert.equal(P.peaksGuideKnobs({ gapDb: 3, targetDriveDb: P.peaksDriveDb(-2), warnDriveDb: P.peaksDriveDb(14) }).target, 0)
})

test('Body guide: amber where the LA-2A averages BODY_GUIDE_EDGE_DB, red at BODY_GUIDE_WARN_DB; the Body knob never re-solves it', slow, async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  const x = narration(SR, { seconds: 12, levelDb: -22 })
  const alignDb = inputAlignDbFor([x], SR)
  const kpAt = body => toKernelParams({ ...VOX_DEFAULTS, peaks: 3, body, deEss: 0, parallel: 0, density: 0, alignDb })
  S.clearVoxPressorMeasureCache()
  const r = S.measureVoxPressor([x], SR, { ...kpAt(4.8), bodyGuidePrRange: P.bodyGuidePrRange() })
  assert.equal(r.bodyGuide, undefined)
  const gr = S.measureVoxPressorGuides([x], SR, { ...kpAt(4.8), bodyGuidePrRange: P.bodyGuidePrRange() })
  assert.ok(gr.bodyGuide.renders <= S.BODY_GUIDE_MAX_RENDERS, `renders ${gr.bodyGuide.renders}`)
  const g = P.bodyGuideKnobs(gr.bodyGuide)
  assert.ok(g.edge > 0 && g.edge <= g.warn, `edge ${g.edge} warn ${g.warn}`)
  // The knobs read back what the guide says.
  if (g.edge < P.BODY_MAX) {
    const at = S.measureVoxPressor([x], SR, kpAt(g.edge))
    assert.ok(Math.abs(at.bodyDb - S.BODY_GUIDE_EDGE_DB) < 0.15, `at edge: ${at.bodyDb}`)
  }
  if (g.warn < P.BODY_MAX) {
    const at = S.measureVoxPressor([x], SR, kpAt(g.warn))
    assert.ok(Math.abs(at.bodyDb - S.BODY_GUIDE_WARN_DB) < 0.15, `at warn: ${at.bodyDb}`)
  }
  // Cached across Body moves; absent unless asked; the rest unchanged by it.
  const again = S.measureVoxPressorGuides([x], SR, { ...kpAt(8), bodyGuidePrRange: P.bodyGuidePrRange() })
  assert.deepEqual(again.bodyGuide, gr.bodyGuide)
  const plain = S.measureVoxPressor([x], SR, kpAt(4.8))
  assert.equal(S.measureVoxPressorGuides([x], SR, kpAt(4.8)).bodyGuide, undefined)
  for (const k of VOX_MEASURED_KEYS) assert.deepEqual(plain[k], r[k], k)
  // A Peaks move changes what Body hears: re-solved (Peaks 8 leaves Body less to do).
  const hot = S.measureVoxPressorGuides([x], SR, { ...toKernelParams({ ...VOX_DEFAULTS, peaks: 8, body: 4.8, deEss: 0, parallel: 0, density: 0, alignDb }), bodyGuidePrRange: P.bodyGuidePrRange() })
  assert.ok(hot.bodyGuide.renders > 0)
  // Mapping: PR to knob, clamped; not reached = the top.
  const m = P.bodyGuideKnobs({ edgePr: P.bodyPrFor(2.5), warnPr: null })
  assert.ok(Math.abs(m.edge - 2.5) < 1e-12)
  assert.equal(m.warn, P.BODY_MAX)
  assert.equal(P.bodyGuideKnobs(null), null)
})

test('two passes: measureUntil body returns Peaks/Body exactly as the full pass, which then matches a cold one', async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const x = narration(SR, { seconds: 8, levelDb: -22 })
  const alignDb = inputAlignDbFor([x], SR)
  const kp = toKernelParams({ ...VOX_DEFAULTS, alignDb, body: 6.25 })
  S.clearVoxPressorMeasureCache()
  const part = S.measureVoxPressor([x], SR, { ...kp, measureUntil: 'body' })
  assert.equal(part.partial, true)
  const full = S.measureVoxPressor([x], SR, kp)
  S.clearVoxPressorMeasureCache()
  const cold = S.measureVoxPressor([x], SR, kp)
  for (const k of ['peaksMakeupDb', 'peaksRestoreDb', 'bodyMakeupDb', 'makeupDb', 'peaksDb', 'peaksBodyDb', 'bodyDb']) {
    assert.equal(part[k], cold[k], k)
  }
  assert.equal(full.partial, undefined)
  for (const k of VOX_MEASURED_KEYS) assert.deepEqual(full[k], cold[k], k)
})

test('Parallel drive: a pure drive offset on the copy\'s detector, for both compressors', async () => {
  const { processVoxPressorBuffer } = await import('../../src/audio/voxPressorProcessor.js')
  const x = narration(SR, { seconds: 4, levelDb: -22 })
  for (const comp of ['la2a', '1176']) {
    const base = toKernelParams({
      ...VOX_DEFAULTS, alignDb: 0, parallelComp: comp, parallel: 50, peaks: 0, body: 0, deEss: 0, density: 0,
      parallelAlignDb: 2, parallelMakeupDb: 3, parallelDeEss: 0,
    })
    base.parallelDriveDb = 0
    const r = p => processVoxPressorBuffer([x], SR, { ...base, ...p }).channelData[0]
    const driven = r({ parallelDriveDb: 6 })
    assert.deepEqual(driven, r({ parallelAlignDb: 8 }), comp)
    assert.notDeepEqual(driven, r({}), comp)
    assert.deepEqual(r({ parallelDriveDb: 0 }), r({}), comp)
  }
})

test('Parallel Drive knob: 2 dB a step, LA-2A 0 / 4.5 / 10 = PR 38 / 56 / 78, the 1176 offset to compress about as hard', async () => {
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  const { scDriveDbFor } = await import('../../src/audio/la2aProcessor.js')
  const la = k => P.parallelDriveDbFor('la2a', k)
  assert.equal(la(0), -6)
  assert.equal(la(4.5), 3)
  assert.equal(la(10), 14)
  for (const [k, pr] of [[0, 38], [4.5, 56], [10, 78]]) {
    assert.ok(Math.abs(scDriveDbFor(50) + la(k) - scDriveDbFor(pr)) < 0.15, `drive ${k} vs PR ${pr}`)
  }
  assert.equal(P.parallelDriveDbFor('1176', 4.5), -1)
  assert.equal(VOX_DEFAULTS.parallelDrive, 3)
  assert.equal(toKernelParams({ ...VOX_DEFAULTS }).parallelDriveDb, 0)
  assert.equal(toKernelParams({ ...VOX_DEFAULTS, parallelComp: '1176' }).parallelDriveDb, -4)
})

test('Output ceiling: the output peak lands on it; SOURCE is bit-identical to no ceiling', slow, () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  const panel = { peaks: 3, body: 4.75, deEss: 40, parallel: 35, density: 30 }
  const { params } = measure(x, panel)
  const render = extra => processVoxPressorBuffer([x], SR, { ...params, ...extra }, { compensate: true }).channelData[0]
  const base = render({})
  const viaPanel = toKernelParams({ ...VOX_DEFAULTS, ceiling: 'source' })
  assert.equal(viaPanel.outputCeilingDb, null)
  assert.deepEqual(render({ outputCeilingDb: null }), base)
  for (const ceiling of ['-1', '-3']) {
    const c = toKernelParams({ ...VOX_DEFAULTS, ceiling }).outputCeilingDb
    assert.equal(c, Number(ceiling))
    const out = render({ outputCeilingDb: c })
    const pk = db(peak(out))
    assert.ok(pk <= c + 1e-5, `${ceiling}: peak ${pk.toFixed(4)} over the ceiling`)
    // ⚠ AT OR JUST UNDER: the gain scales the SOURCE peak onto the ceiling,
    // and the Parallel stage's soft ceiling leaves the output 0.09–0.16 dB
    // under the source peak (a knee never reaches its ceiling), so that much
    // carries through. Never over.
    assert.ok(pk > c - 0.25, `${ceiling}: peak ${pk.toFixed(3)} short of ${c}`)
    // A gain, not a reshaping: the body moves by ceiling − source peak.
    const shift = db(gatedRmsOfChannels([out], SR)) - db(gatedRmsOfChannels([base], SR))
    const want = c - params.sourcePeakDb
    assert.ok(Math.abs(shift - want) < 0.05, `${ceiling}: level ${shift.toFixed(3)} dB, want ${want.toFixed(3)}`)
  }
  // Unmeasured (no source peak), it does nothing.
  const raw = processVoxPressorBuffer([x], SR, { ...params, sourcePeakDb: null }, { compensate: true }).channelData[0]
  assert.deepEqual(processVoxPressorBuffer([x], SR, { ...params, sourcePeakDb: null, outputCeilingDb: -3 }, { compensate: true }).channelData[0], raw)
})

test('Character CLEAN: the LA-2As lose their colour, their gain reduction is unchanged', () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  assert.equal(toKernelParams({ ...VOX_DEFAULTS }).analog, true)
  assert.equal(toKernelParams({ ...VOX_DEFAULTS, character: 'clean' }).analog, false)
  const warm = measure(x, { peaks: 0, body: 6, deEss: 0, parallel: 0 })
  const clean = measure(x, { peaks: 0, body: 6, deEss: 0, parallel: 0, character: 'clean' })
  // The leveling is the same compressor: only the makeup around the valve moves.
  assert.ok(Math.abs(warm.r.bodyDb - clean.r.bodyDb) < 0.15, `leveling ${warm.r.bodyDb.toFixed(2)} vs ${clean.r.bodyDb.toFixed(2)}`)
  const render = p => processVoxPressorBuffer([x], SR, p, { compensate: true }).channelData[0]
  const a = render(warm.params)
  const b = render(clean.params)
  assert.notDeepEqual(a, b)
  // The Parallel LA-2A takes the switch too.
  const k = new VoxPressorKernel(SR)
  k.setParams({ parallelComp: 'la2a', analog: false })
  assert.equal(k.parallelLa2a.analog, false)
  assert.equal(k.la2a.analog, false)
})

test('Peaks SOFT: 4:1 starts catching where HARD does, takes less off and stays below it', () => {
  const x = narration(SR, { seconds: 12, levelDb: -24 })
  assert.equal(toKernelParams({ ...VOX_DEFAULTS }).peaksMode, 'soft')
  assert.equal(peaksModeDriveDb('hard'), 0)
  assert.ok(Math.abs(peaksModeDriveDb('soft') + 1.712 * Math.log2(3)) < 1e-9)
  const at = (peaks, peaksMode) => measure(x, { peaks, body: 0, deEss: 0, parallel: 0, peaksMode }).r
  for (const peaks of [3, 6]) {
    const hard = at(peaks, 'hard')
    const soft = at(peaks, 'soft')
    assert.ok(soft.peaksDb > 0.5, `Peaks ${peaks} SOFT: only ${soft.peaksDb.toFixed(2)} dB`)
    assert.ok(soft.peaksDb < hard.peaksDb, `Peaks ${peaks}: soft ${soft.peaksDb.toFixed(2)} vs hard ${hard.peaksDb.toFixed(2)}`)
  }
})

test('Parallel solve: cached on its inputs, warm start lands on the cold answer, no guess is bit-identical', slow, async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const x = narration(SR, { seconds: 12, levelDb: -22 })
  const alignDb = inputAlignDbFor([x], SR)
  const kpAt = (extra = {}) => toKernelParams({ ...VOX_DEFAULTS, parallel: 35, alignDb, ...extra })
  const PAR = ['parallelAlignDb', 'parallelMakeupDb', 'parallelCeilingKneeDb', 'parallelRestoreDb']
  S.clearVoxPressorMeasureCache()
  const cold = S.measureVoxPressor([x], SR, kpAt())
  // Lo Detail and the output ceiling sit after the Parallel stage: a move of
  // either hands back the cached solve, identical to measuring cold.
  const t = performance.now()
  const dense = S.measureVoxPressor([x], SR, kpAt({ density: 40, ceiling: '-1' }))
  const ms = performance.now() - t
  for (const k of PAR) assert.deepEqual(dense[k], cold[k], k)
  assert.ok(ms < 200, `cached re-measure took ${ms.toFixed(0)} ms`)
  S.clearVoxPressorMeasureCache()
  const denseCold = S.measureVoxPressor([x], SR, kpAt({ density: 40, ceiling: '-1' }))
  for (const k of PAR) assert.deepEqual(dense[k], denseCold[k], `cold ${k}`)
  // The measured values fed back (and the bypass they lift) are not part of the key.
  const fed = S.measureVoxPressor([x], SR, toKernelParams({ ...VOX_DEFAULTS, parallel: 35, alignDb, ...Object.fromEntries(PAR.map(k => [k, cold[k]])) }))
  for (const k of PAR) assert.deepEqual(fed[k], cold[k], `fed ${k}`)
  // A Mix move re-solves; from the last answer it lands within the solve's tolerance.
  S.clearVoxPressorMeasureCache()
  const mixCold = S.measureVoxPressor([x], SR, kpAt({ parallel: 45 }))
  S.clearVoxPressorMeasureCache()
  const mixWarm = S.measureVoxPressor([x], SR, { ...kpAt({ parallel: 45 }), parallelMakeupGuess: cold.parallelMakeupDb })
  assert.ok(Math.abs(mixWarm.parallelMakeupDb - mixCold.parallelMakeupDb) < 0.05,
    `warm ${mixWarm.parallelMakeupDb} vs cold ${mixCold.parallelMakeupDb}`)
  // No guess, no change: the default start is the old one exactly.
  S.clearVoxPressorMeasureCache()
  const none = S.measureVoxPressor([x], SR, { ...kpAt({ parallel: 45 }), parallelMakeupGuess: undefined })
  for (const k of PAR) assert.deepEqual(none[k], mixCold[k], `no guess ${k}`)
})

test('Voice profile passed or measured: the same cache keys (a handed-back profile re-solves nothing)', slow, async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  const x = narration(SR, { seconds: 12, levelDb: -22 })
  const alignDb = inputAlignDbFor([x], SR)
  const kp = { ...toKernelParams({ ...VOX_DEFAULTS, peaks: 3, body: 4.8, deEss: 0, parallel: 0, density: 0, alignDb }), peaksGuideRangeDb: P.peaksGuideRangeDb(), bodyGuidePrRange: P.bodyGuidePrRange() }
  delete kp.cornerHz
  delete kp.voiceF0Hz
  S.clearVoxPressorMeasureCache()
  const m = S.measureVoxPressor([x], SR, kp)
  const g = S.measureVoxPressorGuides([x], SR, kp)
  // The panel's next call hands the measured profile back, Body moved: both guides cached.
  const handed = { ...kp, cornerHz: m.cornerHz, voiceF0Hz: m.voiceF0Hz, bodyPeakReduction: kp.bodyPeakReduction + 4 }
  S.measureVoxPressor([x], SR, handed)
  const g2 = S.measureVoxPressorGuides([x], SR, handed)
  assert.equal(g2.peaksGuide, g.peaksGuide)
  assert.equal(g2.bodyGuide, g.bodyGuide)
  // And the answer is the same either way.
  S.clearVoxPressorMeasureCache()
  const cold = S.measureVoxPressor([x], SR, { ...kp, cornerHz: m.cornerHz, voiceF0Hz: m.voiceF0Hz })
  for (const k of VOX_MEASURED_KEYS) assert.deepEqual(cold[k], m[k], k)
})

test('Guide search: a good secant is not overridden by the step doubling (linear mode)', async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  // The Body guide's shape: ~0.25 dB of average leveling per point of PR.
  const f = d => 0.25 * (d - 44)
  const points = [{ driveDb: 60, v: f(60) }, { driveDb: 64, v: f(64) }]
  const tried = []
  const at = d => { tried.push(d); points.push({ driveDb: d, v: f(d) }) }
  const d = S.findDrive(at, points, q => q.v, 6, 0.1, 38, 78, () => 6 - tried.length)
  // Secant says 68; "at least double the spacing" sent it to 72 first.
  assert.ok(Math.abs(tried[0] - 68) < 1e-9, `first render ${tried[0]}`)
  assert.equal(tried.length, 1)
  assert.ok(Math.abs(f(d) - 6) <= 0.1)
})

test('Guide search: with every point past the goal it steps down, not to the bottom of the range', async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const f = d => 0.25 * (d - 44)
  // One point: halfway towards the bottom, not the bottom.
  const one = [{ driveDb: 61.2, v: f(61.2) }]
  const tried1 = []
  const d1 = S.findDrive(x => { tried1.push(x); one.push({ driveDb: x, v: f(x) }) }, one, q => q.v, 4, 0.1, 38, 78, () => 6 - tried1.length)
  assert.ok(tried1[0] > 38 + 1e-9, `went to the bottom: ${tried1[0]}`)
  assert.ok(Math.abs(f(d1) - 4) <= 0.1)
  // Two points: along their secant, straight onto the answer.
  const two = [{ driveDb: 61.2, v: f(61.2) }, { driveDb: 65, v: f(65) }]
  const tried2 = []
  S.findDrive(x => { tried2.push(x); two.push({ driveDb: x, v: f(x) }) }, two, q => q.v, 4, 0.1, 38, 78, () => 6 - tried2.length)
  assert.equal(tried2.length, 1)
  assert.ok(Math.abs(tried2[0] - 60) < 1e-9, `secant step ${tried2[0]}`)
})

test('Measurement caches are kept per owner: another copy measuring in between evicts nothing', async () => {
  const S = await import('../../src/audio/voxPressorSolve.js')
  const P = await import('../../src/audio/effects/voxPressorParams.js')
  const a = narration(SR, { seconds: 8, levelDb: -22 })
  const b = narration(SR, { seconds: 8, levelDb: -16 })
  const kpFor = (x, owner) => ({
    ...toKernelParams({ ...VOX_DEFAULTS, peaks: 3, body: 4.8, deEss: 0, parallel: 0, density: 0, alignDb: inputAlignDbFor([x], SR) }),
    owner, peaksGuideRangeDb: P.peaksGuideRangeDb(), bodyGuidePrRange: P.bodyGuidePrRange(),
  })
  S.clearVoxPressorMeasureCache()
  S.measureVoxPressor([a], SR, kpFor(a, 'A'))
  const gA = S.measureVoxPressorGuides([a], SR, kpFor(a, 'A'))
  S.measureVoxPressor([b], SR, kpFor(b, 'B'))
  S.measureVoxPressorGuides([b], SR, kpFor(b, 'B'))
  const gA2 = S.measureVoxPressorGuides([a], SR, kpFor(a, 'A'))
  assert.equal(gA2.peaksGuide, gA.peaksGuide)
  assert.equal(gA2.bodyGuide, gA.bodyGuide)
  // The owner never changes an answer: the same request without one is identical.
  // (Both asked COLD — with no measurement to borrow from, as the panel's
  // guide workers ask: the guides then render the Peaks stage themselves and
  // search unseeded, so the edges match a seeded search within its tolerance,
  // not to the bit.)
  S.clearVoxPressorMeasureCache()
  const cold = S.measureVoxPressorGuides([a], SR, kpFor(a, 'A'))
  S.clearVoxPressorMeasureCache()
  const plain = S.measureVoxPressorGuides([a], SR, { ...kpFor(a, 'A'), owner: undefined })
  assert.deepEqual(plain.peaksGuide, cold.peaksGuide)
  assert.deepEqual(plain.bodyGuide, cold.bodyGuide)
  // Cold or after a measurement, the rings land in the same place: within
  // 1 PR (a quarter of a Body step) and 0.5 dB of Peaks drive.
  assert.ok(Math.abs(cold.bodyGuide.edgePr - gA.bodyGuide.edgePr) < 1, `edge ${cold.bodyGuide.edgePr} vs ${gA.bodyGuide.edgePr}`)
  assert.ok(Math.abs(cold.bodyGuide.warnPr - gA.bodyGuide.warnPr) < 1, `warn ${cold.bodyGuide.warnPr} vs ${gA.bodyGuide.warnPr}`)
  for (const k of ['targetDriveDb', 'touchDriveDb', 'warnDriveDb']) {
    assert.ok(Math.abs(cold.peaksGuide[k] - gA.peaksGuide[k]) < 0.5, `${k} ${cold.peaksGuide[k]} vs ${gA.peaksGuide[k]}`)
  }
})

test('the De-ess stage keeps the CLASSIC (DYNAMIC) de-esser whatever the De-Esser plugin defaults to', async () => {
  // The De-Esser ships NATURAL (mode 'event'), whose softener params zero the
  // Duck and EQ; VoxPressor runs no EVENT stage, so it must pin 'dynamic'.
  const { toKernelParams: voxKernel, VOX_DEFAULTS } = await import('../../src/audio/effects/voxPressorParams.js')
  const k = voxKernel({ ...VOX_DEFAULTS, alignDb: 0 })
  assert.ok(k.deEssOn)
  assert.ok(k.deEss.duck > 0, 'the De-ess stage would cut nothing')
})
