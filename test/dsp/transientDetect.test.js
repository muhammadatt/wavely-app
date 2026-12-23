/**
 * The transient slicer (src/audio/dsp/transientDetect.js) — a ReCycle /
 * Slice-X style beat slicer, replacing Cool Edit's rise-based "Find Beats and
 * Mark" rather than reproducing it.
 *
 * ⚠ SYNTHETIC MATERIAL. These are decaying sine hits, shaped noise and held
 * tones at known times, which is the right instrument for the placement claims
 * (every onset is known to the sample) and the wrong one for judging how it
 * behaves on a real break. No real drum loop has been through it.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  FRAME_SIZE, HOP_SIZE, TRANSIENT_DEFAULTS, TRANSIENT_LIMITS,
  normalizeTransientSettings, onsetEnvelope, findTransients, sliceSpans,
} from '../../src/audio/dsp/transientDetect.js'

const SR = 48000
const dbToGain = db => 10 ** (db / 20)

/** A deterministic noise source — the same loop every run. */
function noiseSource(seed = 11) {
  let s = seed
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1
}

/**
 * A drum-loop-ish signal: a decaying 90 Hz hit on each beat over a quiet floor.
 * `bassDb` adds a SUSTAINED tone under everything; `hatsDb` quiet offbeat noise.
 */
function loop({ beats = 8, beatS = 0.5, hitS = 0.06, bassDb = null, hatsDb = null } = {}) {
  const rnd = noiseSource()
  const n = Math.round(beats * beatS * SR)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = rnd() * dbToGain(-66)
  for (let k = 0; k < beats; k++) {
    const at = Math.round(k * beatS * SR)
    for (let i = 0; i < Math.round(hitS * SR) && at + i < n; i++) {
      const e = Math.exp(-i / (0.012 * SR))
      ch[at + i] += e * 0.6 * Math.sin((2 * Math.PI * 90 * i) / SR) + e * 0.25 * rnd()
    }
  }
  if (bassDb !== null) {
    const a = dbToGain(bassDb) * Math.SQRT2
    for (let i = 0; i < n; i++) ch[i] += a * Math.sin((2 * Math.PI * 55 * i) / SR)
  }
  if (hatsDb !== null) {
    const a = dbToGain(hatsDb)
    for (let k = 0; k < beats; k++) {
      const at = Math.round((k + 0.5) * beatS * SR)
      for (let i = 0; i < Math.round(0.02 * SR) && at + i < n; i++) {
        ch[at + i] += Math.exp(-i / (0.004 * SR)) * a * rnd()
      }
    }
  }
  return [ch]
}

/** Beats 1..n-1 of a default loop; beat 0 is at sample 0 — see its own test. */
const beatsAfterZero = (beats = 8, beatS = 0.5) =>
  [...Array(beats - 1)].map((_, i) => (i + 1) * beatS)

/** Assert `found` matches `want` within `tol` seconds, pairwise. */
function assertTimes(found, want, tol, label = '') {
  assert.equal(found.length, want.length,
    `${label} expected ${want.length} hits, got ${found.length}: ${JSON.stringify(found.map(n => +n.toFixed(3)))}`)
  found.forEach((t, i) => assert.ok(Math.abs(t - want[i]) <= tol,
    `${label} hit ${i} at ${t.toFixed(4)}, expected ${want[i]} (±${tol})`))
}

// ── Settings ────────────────────────────────────────────────────────────────

test('settings are filled in, coerced and clamped', () => {
  assert.deepEqual(normalizeTransientSettings(), TRANSIENT_DEFAULTS)
  assert.equal(normalizeTransientSettings({ sensitivity: '70' }).sensitivity, 70)
  assert.equal(normalizeTransientSettings({ sensitivity: 500 }).sensitivity,
    TRANSIENT_LIMITS.sensitivity.max)
  assert.equal(normalizeTransientSettings({ sensitivity: NaN }).sensitivity,
    TRANSIENT_DEFAULTS.sensitivity)
  assert.equal(normalizeTransientSettings({ minSliceMs: 1 }).minSliceMs,
    TRANSIENT_LIMITS.minSliceMs.min)
})

// ── The onset function ──────────────────────────────────────────────────────

test('the frame-0 flux artifact is zeroed', () => {
  // `prev` starts at zero, so frame 0 reads every bin as a rise: measured 3521
  // against a typical 103 on this loop. Left in, it is the loudest "hit" in any
  // file and drags the moving median up around it.
  const { flux } = onsetEnvelope(loop(), SR)
  assert.equal(flux[0], 0)
  const rest = Array.from(flux.slice(1))
  assert.ok(Math.max(...rest) > 0, 'and the rest of the envelope still has peaks')
})

/** A tone from `fromS` to `toS`; `fadeS` tapers its release. */
function tonePassage(fadeS) {
  const rnd = noiseSource()
  const n = Math.round(2 * SR)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = rnd() * dbToGain(-66)
  const a = Math.round(0.5 * SR)
  const b = Math.round(1.5 * SR)
  const fade = Math.round(fadeS * SR)
  for (let i = a; i < b; i++) {
    const left = b - i
    const g = fade && left < fade ? 0.3 * (left / fade) : 0.3
    ch[i] += g * Math.sin((2 * Math.PI * 220 * i) / SR)
  }
  return [ch]
}

test('the flux rises at a hit and not at a release that fades', () => {
  // Half-wave rectification is what makes this an ONSET function: the bins of
  // a sound that is dying away all FALL, and a fall must read as nothing.
  const { flux, hopS } = onsetEnvelope(tonePassage(0.05), SR)
  // The flux peaks a frame or two either side of the event, so compare the
  // largest reading in a window round each rather than one exact frame.
  const near = (t, spanS = 0.04) => {
    let m = 0
    for (let f = Math.round((t - spanS) / hopS); f <= Math.round((t + spanS) / hopS); f++) {
      if (flux[f] > m) m = flux[f]
    }
    return m
  }
  const steady = flux[Math.round(1.0 / hopS)]
  const onset = near(0.5)
  // ⚠ Stated against the STEADY reading, not as a ratio between the two
  // events. A 5x margin was asserted first and a tone's onset gives 3.5x: only
  // a few bins rise when a narrowband sound starts, the same reason a
  // broadband tick out-fluxes a bass drum further down. What matters is that
  // the onset stands out and the fade does not.
  assert.ok(onset > steady * 2.5,
    `the start stands out (${onset.toFixed(1)} vs steady ${steady.toFixed(1)})`)
  assert.ok(near(1.5) < steady * 1.5,
    `the fade-out reads as no event (${near(1.5).toFixed(1)} vs steady ${steady.toFixed(1)})`)
})

test('a tone CUT dead does read as a transient, and should', () => {
  // ⚠ The first version of the test above cut the tone at a sample boundary
  // and expected silence from the detector. An instantaneous cut is a step,
  // and a step is broadband — measured flux 261 against 110 steady, where a
  // faded release reads 127. It is a real click, so finding it is right; the
  // detector is not wrong, the earlier test signal was.
  const { flux, hopS } = onsetEnvelope(tonePassage(0), SR)
  let cut = 0
  for (let f = Math.round(1.46 / hopS); f <= Math.round(1.54 / hopS); f++) {
    if (flux[f] > cut) cut = flux[f]
  }
  const steady = flux[Math.round(1.0 / hopS)]
  assert.ok(cut > steady * 2, `an abrupt cut is an event (${cut.toFixed(1)} vs ${steady.toFixed(1)})`)
})

test('empty or too-short audio yields nothing and does not throw', () => {
  assert.deepEqual(findTransients([new Float32Array(0)], SR), [])
  assert.deepEqual(findTransients([], SR), [])
  assert.deepEqual(findTransients([new Float32Array(FRAME_SIZE - 1)], SR), [])
})

test('digital silence has no transients', () => {
  assert.deepEqual(findTransients([new Float32Array(SR)], SR), [])
})

// ── Placement ───────────────────────────────────────────────────────────────

test('every hit is placed within a millisecond of where it really is', () => {
  // The audible claim. ⚠ The flux PEAK is inherently ~15 ms early — a hit only
  // has to enter the 1024-sample window to raise that frame — so the onset is
  // refined on the waveform afterwards. Without that refinement these landed
  // 36 ms early and every slice carried the previous hit's tail.
  assertTimes(findTransients(loop(), SR), beatsAfterZero(), 0.002)
})

test('a hit at sample zero is NOT reported, and the slicer does not need it', () => {
  // Structural: the rise happens in frame 0, whose flux is the artifact above.
  // It costs nothing because sliceSpans always cuts at 0, so the loop still
  // comes out as 8 slices — but findTransients' own count is 7, and a caller
  // placing bare markers would be one short at the very start.
  const found = findTransients(loop(), SR)
  assert.equal(found.length, 7)
  assert.ok(found[0] > 0.4, 'the first reported hit is beat 1, not beat 0')
  assert.equal(sliceSpans(found, 4).length, 8, 'but the slices are all there')
})

test('placement holds at 44.1 kHz too', () => {
  // The rate that caught the phrase detector out. Nothing here is derived from
  // a nominal millisecond figure, so this is a guard rather than a fix.
  const sr = 44100
  const rnd = noiseSource()
  const n = Math.round(4 * sr)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = rnd() * dbToGain(-66)
  for (let k = 0; k < 8; k++) {
    const at = Math.round(k * 0.5 * sr)
    for (let i = 0; i < Math.round(0.06 * sr) && at + i < n; i++) {
      const e = Math.exp(-i / (0.012 * sr))
      ch[at + i] += e * 0.6 * Math.sin((2 * Math.PI * 90 * i) / sr) + e * 0.25 * rnd()
    }
  }
  assertTimes(findTransients([ch], sr), beatsAfterZero(), 0.003, '44.1k:')
})

// ── What a rise detector cannot do ──────────────────────────────────────────

test('HITS UNDER A SUSTAINED BASSLINE ARE FOUND — the reason this exists', () => {
  // Cool Edit's beat finder is a rise detector (Decibel Rise, Rise Time) and
  // our level detector is a threshold pair; both need the level to fall between
  // hits, and phraseDetect's own test pins that they cannot separate these at
  // any setting. Spectral flux reads the change in the SHAPE of the spectrum,
  // so the kick's new bins show up over the tone's steady ones.
  for (const bassDb of [-24, -12]) {
    // ⚠ The tolerance is wider than the 2 ms the clean loop gets: a sustained
    // bass swings the attack locator's short RMS window through a trough every
    // half cycle. High-passing the locator at 120 Hz took the worst error from
    // 18.2 ms to 3.8 ms; what is left is the honest residual.
    assertTimes(findTransients(loop({ bassDb }), SR), beatsAfterZero(), 0.02,
      `bass ${bassDb} dB:`)
  }
})

test('the level detector really does fail the same case', () => {
  // Not taken on trust: the comparison that justifies a second detector is
  // asserted here, against the real module.
  return import('../../src/audio/dsp/phraseDetect.js').then(({ findPhrases }) => {
    const data = loop({ bassDb: -12 })
    assert.ok(findPhrases(data, SR).length < 4,
      'a level detector cannot separate hits over a held tone')
    assert.equal(findTransients(data, SR).length, 7, 'the transient detector can')
  })
})

test('quiet offbeat hats are found beside loud kicks', () => {
  // What the log compression buys. On linear magnitudes the kicks' flux is
  // thousands of times the hats', and no single threshold sees both.
  const found = findTransients(loop({ hatsDb: -40 }), SR)
  assert.ok(found.length >= 14,
    `expected kicks and hats (~15), got ${found.length}`)
  // The hats sit halfway between the kicks.
  assert.ok(found.some(t => Math.abs(t - 0.25) < 0.01), 'the first hat was found')
  assert.ok(found.some(t => Math.abs(t - 0.75) < 0.01), 'and the second')
})

// ── Sensitivity and the minimum gap ─────────────────────────────────────────

test('sensitivity changes how much is found, in the direction the label says', () => {
  // A loop of loud kicks and much quieter hats: there is something for the
  // control to reach. Low must not find MORE than high.
  const data = loop({ hatsDb: -46 })
  const low = findTransients(data, SR, { sensitivity: 5 }).length
  const high = findTransients(data, SR, { sensitivity: 95 }).length
  assert.ok(high >= low, `sensitivity 95 found ${high}, 5 found ${low}`)
})

test('the minimum gap is honoured', () => {
  const found = findTransients(loop({ hatsDb: -40 }), SR, { minSliceMs: 400 })
  for (let i = 1; i < found.length; i++) {
    assert.ok(found[i] - found[i - 1] >= 0.39,
      `hits ${i - 1} and ${i} are ${(found[i] - found[i - 1]).toFixed(3)} s apart`)
  }
})

test('the refractory keeps the bigger SPECTRAL CHANGE, which is not the louder hit', () => {
  // ⚠ A PROPERTY WORTH KNOWING, AND A REAL WART ON REAL MATERIAL. Flux
  // measures how much the spectrum CHANGED, not how loud the result is, and a
  // broadband click changes every bin at once where a bass drum changes a
  // handful. Measured: a 5 ms noise tick at amplitude 0.02 produces flux 587;
  // a 60 ms 90 Hz kick at amplitude 0.60 — thirty times the amplitude —
  // produces 315. So inside the refractory gap the tick wins.
  //
  // On a record that means vinyl crackle or a mouth click can take the slice
  // point off the kick next to it. The user's tools for that are sensitivity
  // and the minimum gap; a band-weighted flux would be the real answer and is
  // not something to tune without real material to tune against.
  //
  // This test asserts the behaviour as it IS. An earlier version asserted that
  // the louder hit wins, which was an assumption about the word "stronger".
  const rnd = noiseSource()
  const n = Math.round(2 * SR)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = rnd() * dbToGain(-66)
  const tickAt = Math.round(0.95 * SR)
  for (let i = 0; i < Math.round(0.005 * SR); i++) {
    ch[tickAt + i] += Math.exp(-i / (0.001 * SR)) * 0.02 * rnd()
  }
  const kickAt = Math.round(1.0 * SR)
  for (let i = 0; i < Math.round(0.06 * SR); i++) {
    const e = Math.exp(-i / (0.012 * SR))
    ch[kickAt + i] += e * 0.6 * Math.sin((2 * Math.PI * 90 * i) / SR)
  }
  const found = findTransients([ch], SR, { minSliceMs: 120 })
  assert.equal(found.length, 1, `one of the pair survives, got ${JSON.stringify(found)}`)
  assert.ok(Math.abs(found[0] - 0.95) < 0.015,
    `the broadband tick wins on flux, so the kept point is ~0.95, got ${found[0]}`)
  // And with no refractory binding them together, BOTH are found.
  const both = findTransients([ch], SR, { minSliceMs: 10 })
  assert.equal(both.length, 2, `separately, both are events: ${JSON.stringify(both)}`)
})

// ── Slices ──────────────────────────────────────────────────────────────────

test('slices TILE the span exactly — every sample in one slice', () => {
  const found = findTransients(loop(), SR)
  const slices = sliceSpans(found, 4)
  const covered = slices.reduce((a, s) => a + (s.end - s.start), 0)
  assert.ok(Math.abs(covered - 4) < 1e-9, `covered ${covered}, expected 4`)
  assert.equal(slices[0].start, 0, 'from the very start')
  assert.equal(slices[slices.length - 1].end, 4, 'to the very end')
  for (let i = 1; i < slices.length; i++) {
    assert.equal(slices[i].start, slices[i - 1].end, 'with no gap or overlap')
  }
})

test('no transients means one slice, the whole span', () => {
  assert.deepEqual(sliceSpans([], 4), [{ start: 0, end: 4 }])
})

test('a sliver shorter than the minimum is absorbed, not exported as a click', () => {
  // Two hits 5 ms apart would otherwise make a 5 ms file.
  const slices = sliceSpans([1.0, 1.005, 2.0], 3, { minSliceMs: 60 })
  for (const s of slices) assert.ok(s.end - s.start >= 0.06 - 1e-9,
    `slice ${JSON.stringify(s)} is under the minimum`)
  const covered = slices.reduce((a, s) => a + (s.end - s.start), 0)
  assert.ok(Math.abs(covered - 3) < 1e-9, 'and the span is still fully covered')
})

test('transients outside the span, or duplicated, do not break the tiling', () => {
  const slices = sliceSpans([-1, 0, 1.0, 1.0, 5, 3], 3, { minSliceMs: 10 })
  const covered = slices.reduce((a, s) => a + (s.end - s.start), 0)
  assert.ok(Math.abs(covered - 3) < 1e-9, `covered ${covered}`)
  for (const s of slices) assert.ok(s.end > s.start && s.start >= 0 && s.end <= 3)
})

test('the frame and hop are the documented ones', () => {
  assert.equal(FRAME_SIZE, 1024)
  assert.equal(HOP_SIZE, 256)
})
