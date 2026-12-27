/**
 * The window-at-a-time measurements against the in-memory ones they stand in
 * for on a region too long to hold (docs/disk-backed-audio-stage-2.md, step
 * 6): the same audio pushed in windows of awkward sizes must give the same
 * answer.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { measureLoudness, createLoudnessMeter } from '../../src/audio/dsp/loudness.js'
import { measureStatistics, createStatisticsMeter } from '../../src/audio/dsp/statistics.js'
import {
  renderLoudnessNormalize, createGainLimiter, applyGain, limitToCeiling, normalizeSteps,
} from '../../src/audio/dsp/loudnessNormalize.js'
import {
  findPhrases, phraseEnvelopeDb, createPhraseEnvelope, findPhrasesInEnvelope,
} from '../../src/audio/dsp/phraseDetect.js'
import {
  findTransients, onsetEnvelope, createOnsetFlux, pickOnsetFrames, createOnsetRefiner,
} from '../../src/audio/dsp/transientDetect.js'
import { averageSpectrum, createAverageSpectrum } from '../../src/audio/dsp/averageSpectrum.js'

const SR = 16000

/** Speech-like: bursts of tone and noise with pauses, a stretch of exact zeros, a few clicks. */
function material(seconds, channels = 2, seed = 7) {
  const n = Math.round(seconds * SR)
  let s = seed
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1
  const out = Array.from({ length: channels }, () => new Float32Array(n))
  for (let i = 0; i < n; i++) {
    const t = i / SR
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 1.7 * t)) ** 2
    const phrase = (t % 4) < 2.8 ? 1 : 0
    const v = phrase * syllable * (0.4 * Math.sin(2 * Math.PI * 180 * t) + 0.1 * rnd()) + 0.002 * rnd()
    for (let c = 0; c < channels; c++) out[c][i] = v * (c ? 0.8 : 1)
  }
  // Digital silence, and hits for the slicer.
  for (const ch of out) ch.fill(0, Math.round(5.2 * SR), Math.round(5.9 * SR))
  for (let k = 1; k < seconds; k += 1.3) {
    const at = Math.round(k * SR)
    for (const ch of out) for (let i = 0; i < 200 && at + i < n; i++) ch[at + i] += 0.5 * Math.exp(-i / 30) * (i % 2 ? 1 : -1)
  }
  return out
}

const SIZES = [1, 127, 4096, 5000, 1 << 18]

function inWindows(channelData, size, push) {
  const n = channelData[0].length
  for (let at = 0; at < n; at += size) push(channelData.map(ch => ch.subarray(at, Math.min(n, at + size))))
}

const near = (a, b, tol, what) => {
  if (a === b) return
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
}

for (const seconds of [0.2, 12.37]) {
  const data = material(seconds)

  test(`loudness, ${seconds} s: windows give the in-memory reading`, () => {
    const whole = measureLoudness(data, SR)
    for (const size of SIZES) {
      if (size === 1 && seconds > 1) continue
      const meter = createLoudnessMeter(SR, 2)
      inWindows(data, size, d => meter.push(d))
      const got = meter.finish()
      assert.equal(got.lufs, whole.lufs, `lufs at ${size}`)
      assert.equal(got.samplePeakDb, whole.samplePeakDb)
      near(got.rmsDb, whole.rmsDb, 1e-9, 'rms')
      near(got.truePeakDb, whole.truePeakDb, 1e-9, `true peak at ${size}`)
      assert.equal(got.short, whole.short)
      assert.equal(got.durationS, whole.durationS)
    }
  })

  test(`statistics, ${seconds} s: windows give the in-memory figures`, () => {
    const whole = measureStatistics(data, SR)
    for (const size of SIZES) {
      if (size === 1 && seconds > 1) continue
      const meter = createStatisticsMeter(SR, 2)
      inWindows(data, size, d => meter.push(d))
      const got = meter.finish()
      for (const key of Object.keys(whole)) {
        if (key === 'channels') continue
        if (typeof whole[key] === 'number') near(got[key], whole[key], 1e-9, `${key} at ${size}`)
        else assert.equal(got[key], whole[key], key)
      }
      whole.channels.forEach((c, i) => {
        for (const key of Object.keys(c)) near(got.channels[i][key], c[key], 1e-9, `channel ${i} ${key} at ${size}`)
      })
    }
  })
}

test('statistics: nothing pushed is null, as an empty region is', () => {
  assert.equal(createStatisticsMeter(SR, 2).finish(), null)
  assert.equal(measureStatistics([new Float32Array(0)], SR), null)
})

test('true peak: a known peak screens exactly as the in-memory pass does', () => {
  const data = material(3)
  const whole = measureLoudness(data, SR)
  const meter = createLoudnessMeter(SR, 2, { knownPeak: 10 ** (whole.samplePeakDb / 20) })
  inWindows(data, 999, d => meter.push(d))
  assert.equal(meter.finish().truePeakDb, whole.truePeakDb)
})

test('the gain and limiter in windows are the in-memory render, sample for sample', () => {
  const data = material(4)
  for (const [gainDb, ceilingDb] of [[9, -3], [20, -1], [-4, null], [6, -40]]) {
    let want = applyGain(data, gainDb)
    if (ceilingDb !== null) want = limitToCeiling(want, ceilingDb, SR)
    for (const size of [1, 63, 4096, 1 << 18]) {
      const stage = createGainLimiter(2, gainDb, ceilingDb, SR)
      const parts = [[], []]
      inWindows(data, size, d => stage.push(d).forEach((o, c) => parts[c].push(o)))
      stage.flush().forEach((o, c) => parts[c].push(o))
      for (let c = 0; c < 2; c++) {
        const got = Float32Array.from(parts[c].flatMap(p => Array.from(p)))
        assert.deepEqual(got, want[c], `gain ${gainDb} ceiling ${ceilingDb} window ${size} channel ${c}`)
      }
    }
  }
})

test('the limiter in windows handles a region shorter than its lookahead', () => {
  const data = [Float32Array.from([0.9, -0.8, 0.7])]
  const want = limitToCeiling(applyGain(data, 6), -6, SR)
  const stage = createGainLimiter(1, 6, -6, SR)
  const got = [...stage.push(data)[0], ...stage.flush()[0]]
  assert.deepEqual(Float32Array.from(got), want[0])
})

test('the normalizer solve, driven a pass at a time, is renderLoudnessNormalize', () => {
  const data = material(6)
  const cases = [
    [{ targetDb: -16, unit: 'LUFS', ceilingDb: -1 }, 'limit'],
    [{ targetDb: -14, unit: 'LUFS', ceilingDb: -1 }, 'safe'],
    [{ targetDb: -20, unit: 'RMS', ceilingDb: -3 }, 'limit'],
    [{ targetDb: -30, unit: 'LUFS', ceilingDb: -1 }, 'limit'],
  ]
  for (const [target, mode] of cases) {
    const want = renderLoudnessNormalize(data, SR, target, mode)
    const before = createLoudnessMeter(SR, 2)
    inWindows(data, 5000, d => before.push(d))
    const steps = normalizeSteps(before.finish(), target, mode)
    const pass = ({ gainDb, ceilingDb }) => {
      const stage = createGainLimiter(2, gainDb, ceilingDb, SR)
      const meter = createLoudnessMeter(SR, 2, { lufs: target.unit !== 'RMS', rms: target.unit === 'RMS', truePeak: target.unit !== 'RMS' })
      const parts = [[], []]
      const take = (out) => { meter.push(out); out.forEach((o, c) => parts[c].push(...o)) }
      inWindows(data, 5000, d => take(stage.push(d)))
      take(stage.flush())
      const m = meter.finish()
      return {
        out: parts.map(p => Float32Array.from(p)),
        achievedDb: target.unit === 'RMS' ? m.rmsDb : m.lufs,
        achievedPeakDb: target.unit === 'RMS' ? m.samplePeakDb : m.truePeakDb,
      }
    }
    let step = steps.next()
    let passes = 0
    while (!step.done) { step = steps.next(pass(step.value)); passes++ }
    const { render, report } = step.value
    assert.equal(report.passes, want.report.passes)
    assert.equal(passes, want.report.passes)
    for (const key of Object.keys(want.report)) {
      if (typeof want.report[key] === 'number') near(report[key], want.report[key], 1e-9, `${key} (${target.unit} ${mode})`)
      else assert.equal(report[key], want.report[key], key)
    }
    assert.deepEqual(pass(render).out[0], want.channelData[0])
  }
})

test('a silent region asks for no pass and no render', () => {
  const before = measureLoudness([new Float32Array(SR)], SR)
  const step = normalizeSteps(before, { targetDb: -16, unit: 'LUFS', ceilingDb: -1 }, 'limit').next()
  assert.equal(step.done, true)
  assert.equal(step.value.render, null)
  assert.equal(step.value.report.passes, 0)
})

test('phrases: the envelope in windows is the in-memory one, and so are the phrases', () => {
  const data = material(12.37)
  const whole = phraseEnvelopeDb(data, SR)
  for (const size of [1, 79, 80, 4096, 1 << 18]) {
    const builder = createPhraseEnvelope(SR, 2)
    inWindows(data, size, d => builder.push(d))
    const { env, length } = builder.finish()
    assert.deepEqual(env, whole, `window ${size}`)
    assert.equal(length, data[0].length)
    assert.deepEqual(findPhrasesInEnvelope(env, length, SR, { silenceDb: -40, validDb: -30 }), findPhrases(data, SR, { silenceDb: -40, validDb: -30 }))
  }
  assert.ok(findPhrases(data, SR, { silenceDb: -40, validDb: -30 }).length > 1)
})

test('transients: two windowed passes find the hits findTransients finds', () => {
  const data = material(12.37)
  const want = findTransients(data, SR, { sensitivity: 60 })
  assert.ok(want.length > 3)
  const { flux: wholeFlux } = onsetEnvelope(data, SR)
  for (const size of [100, 256, 4096, 1 << 18]) {
    const first = createOnsetFlux(SR, 2)
    inWindows(data, size, d => first.push(d))
    const { flux, hopS, length } = first.finish()
    assert.deepEqual(flux, wholeFlux, `flux at ${size}`)
    assert.equal(length, data[0].length)
    const frames = pickOnsetFrames(flux, hopS, { sensitivity: 60 })
    const second = createOnsetRefiner(SR, 2, frames)
    inWindows(data, size, d => second.push(d))
    assert.deepEqual(second.finish(), want, `hits at ${size}`)
  }
})

test('transients: a region shorter than a frame has none either way', () => {
  const data = [new Float32Array(500).fill(0.2)]
  const first = createOnsetFlux(SR, 1)
  first.push(data)
  assert.equal(first.finish().flux.length, 0)
  assert.deepEqual(findTransients(data, SR), [])
})

test('average spectrum: windows give the in-memory spectrum', () => {
  for (const seconds of [0.05, 3.3]) {
    const data = material(seconds)
    for (const fftSize of [1024, 4096]) {
      const want = averageSpectrum(data, SR, fftSize)
      for (const size of [333, 4096, 1 << 18]) {
        const acc = createAverageSpectrum(SR, 2, fftSize)
        inWindows(data, size, d => acc.push(d))
        const got = acc.finish()
        assert.equal(got.frames, want.frames, `frames, ${seconds} s fft ${fftSize} window ${size}`)
        assert.deepEqual(got.db, want.db)
        assert.deepEqual(got.peakDb, want.peakDb)
      }
    }
  }
})
