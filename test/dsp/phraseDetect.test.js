/**
 * The phrase detector (src/audio/dsp/phraseDetect.js) — Cool Edit Pro's
 * silence detector, shared by Auto-Cue and (later) Delete Silence.
 *
 * ⚠ THE MATERIAL HERE IS SYNTHETIC: tones and shaped noise at known levels,
 * not narration. That is the right instrument for the state machine (every
 * edge is known to the sample, so back-dating can be asserted exactly) and the
 * WRONG one for the Find Levels margins, which are reasoned and are only
 * sanity-checked here. No real recording has been run through this yet.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PHRASE_DEFAULTS, PHRASE_BLOCK_MS, PHRASE_LIMITS,
  normalizePhraseSettings, phraseEnvelopeDb, findPhrases, gapsBetween,
  phraseBounds, suggestLevels,
} from '../../src/audio/dsp/phraseDetect.js'

const SR = 48000
const dbToGain = db => 10 ** (db / 20)

/** One channel of `seconds`, silent (digital zero) unless written into. */
const blank = seconds => [new Float32Array(Math.round(seconds * SR))]

/**
 * Write a tone at `db` (RMS) into `ch` from `fromS` to `toS`. A sine's RMS is
 * its amplitude / √2, so the amplitude is scaled up to land the RMS on `db`.
 */
function tone(ch, fromS, toS, db, freq = 200) {
  const amp = dbToGain(db) * Math.SQRT2
  const from = Math.round(fromS * SR)
  const to = Math.round(toS * SR)
  for (let i = from; i < to; i++) ch[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR)
}

/** Levels either side of the defaults, so intent is readable in the tests. */
const LOUD = -12          // well above validDb (−34)
const BAND = -40          // between silenceDb (−48) and validDb: inert
const QUIET = -70         // well below silenceDb

// ── Settings ────────────────────────────────────────────────────────────────

test('the defaults are the manual\'s, and silence sits below valid', () => {
  assert.equal(PHRASE_DEFAULTS.silenceMs, 140)
  assert.equal(PHRASE_DEFAULTS.validDb, -34)
  assert.equal(PHRASE_DEFAULTS.validMs, 25)
  assert.ok(PHRASE_DEFAULTS.silenceDb < PHRASE_DEFAULTS.validDb,
    'the trigger needs a band between the two')
})

test('settings are filled in, coerced and clamped', () => {
  assert.deepEqual(normalizePhraseSettings(), PHRASE_DEFAULTS)
  assert.equal(normalizePhraseSettings({ silenceDb: -60 }).silenceDb, -60)
  assert.equal(normalizePhraseSettings({ silenceDb: '-60' }).silenceDb, -60,
    'a field\'s string value is a number')
  assert.equal(normalizePhraseSettings({ silenceDb: -500 }).silenceDb, PHRASE_LIMITS.silenceDb.min)
  assert.equal(normalizePhraseSettings({ silenceDb: 40 }).silenceDb, PHRASE_LIMITS.silenceDb.max)
  assert.equal(normalizePhraseSettings({ validMs: NaN }).validMs, PHRASE_DEFAULTS.validMs,
    'an unparseable field falls back rather than poisoning the scan')
  // Partial settings keep the other three.
  assert.equal(normalizePhraseSettings({ validDb: -20 }).silenceMs, 140)
})

// ── The envelope ────────────────────────────────────────────────────────────

test('the envelope reads a tone at its RMS', () => {
  const [ch] = blank(1)
  tone(ch, 0, 1, -20)
  const env = phraseEnvelopeDb([ch], SR)
  // Mid-file blocks, clear of the ends.
  assert.ok(Math.abs(env[50] - -20) < 0.5, `read ${env[50]}`)
})

test('digital silence reads as -Infinity, not a small number', () => {
  const env = phraseEnvelopeDb(blank(0.1), SR)
  assert.equal(env[0], -Infinity)
})

test('the envelope takes the LOUDEST channel, not the mean', () => {
  const n = Math.round(0.1 * SR)
  const left = new Float32Array(n)
  const right = new Float32Array(n)
  tone(left, 0, 0.1, -20)          // right stays silent
  const env = phraseEnvelopeDb([left, right], SR)
  assert.ok(Math.abs(env[5] - -20) < 0.5,
    `a one-sided phrase reads at its real level, got ${env[5]}`)
})

test('one block per 5 ms', () => {
  assert.equal(PHRASE_BLOCK_MS, 5)
  assert.equal(phraseEnvelopeDb(blank(1), SR).length, 200)
})

// ── The state machine ───────────────────────────────────────────────────────

test('one phrase in the middle of silence is found', () => {
  const [ch] = blank(3)
  tone(ch, 1, 2, LOUD)
  const found = findPhrases([ch], SR)
  assert.equal(found.length, 1)
  assert.ok(Math.abs(found[0].start - 1) <= 0.01, `start ${found[0].start}`)
  assert.ok(Math.abs(found[0].end - 2) <= 0.01, `end ${found[0].end}`)
})

test('THE START IS BACK-DATED to where the signal rose, not where it qualified', () => {
  // With validMs 25 the confirming block is 25 ms in. A start reported there
  // would clip the attack of every first word.
  const [ch] = blank(2)
  tone(ch, 0.5, 1.5, LOUD)
  const [p] = findPhrases([ch], SR)
  assert.ok(p.start <= 0.5 + PHRASE_BLOCK_MS / 1000,
    `start ${p.start} must sit at the rise (0.5), not at 0.525`)
})

test('THE END IS BACK-DATED to where the signal fell, not 140 ms later', () => {
  // Reported at the confirming block, every range would carry silenceMs of
  // dead air — the single most audible way to get this wrong.
  const [ch] = blank(3)
  tone(ch, 0.5, 1.5, LOUD)
  const [p] = findPhrases([ch], SR)
  assert.ok(p.end <= 1.5 + PHRASE_BLOCK_MS / 1000,
    `end ${p.end} must sit at the fall (1.5), not at 1.64`)
})

test('two phrases split only when the pause outlasts silenceMs', () => {
  const [ch] = blank(4)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 1.5, 2.0, LOUD)      // a 500 ms pause: well past 140 ms
  assert.equal(findPhrases([ch], SR).length, 2)
})

test('a pause SHORTER than silenceMs keeps the words together', () => {
  // The manual's own reason for the duration: "keep groups of words together".
  const [ch] = blank(3)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 1.05, 1.5, LOUD)     // a 50 ms pause, under the 140 ms default
  const found = findPhrases([ch], SR)
  assert.equal(found.length, 1, 'one phrase, not two')
  assert.ok(Math.abs(found[0].end - 1.5) <= 0.01)
})

test('a click too short to qualify never opens a phrase', () => {
  // "ignore short periods of undesired audio (like clicks, static...)"
  const [ch] = blank(2)
  tone(ch, 1.0, 1.01, LOUD)     // 10 ms, under the 25 ms default
  assert.deepEqual(findPhrases([ch], SR), [])
})

test('a click long enough DOES qualify — the duration is the only guard', () => {
  const [ch] = blank(2)
  tone(ch, 1.0, 1.05, LOUD)     // 50 ms, over the default
  assert.equal(findPhrases([ch], SR).length, 1)
})

test('the band between the two levels is inert: it neither opens nor closes', () => {
  // Audio at BAND is above silenceDb and below validDb. On its own it must
  // start nothing...
  const [quiet] = blank(2)
  tone(quiet, 0.5, 1.5, BAND)
  assert.deepEqual(findPhrases([quiet], SR), [], 'band-level audio opens no phrase')

  // ...and inside a phrase it must not end one, which is what stops a decaying
  // word tail from being cut off mid-fall.
  const [ch] = blank(4)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 1.0, 2.0, BAND)      // a long quiet tail
  tone(ch, 2.0, 2.5, LOUD)
  const found = findPhrases([ch], SR)
  assert.equal(found.length, 1, 'the tail holds the phrase open')
  assert.ok(Math.abs(found[0].end - 2.5) <= 0.01)
})

test('audio below silenceDb is what ends a phrase', () => {
  const [ch] = blank(4)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 1.0, 2.0, QUIET)     // below silenceDb, unlike BAND above
  tone(ch, 2.0, 2.5, LOUD)
  assert.equal(findPhrases([ch], SR).length, 2)
})

test('a phrase still open at the end of the audio closes at the end', () => {
  const [ch] = blank(1)
  tone(ch, 0.5, 1.0, LOUD)      // runs to the last sample
  const [p] = findPhrases([ch], SR)
  assert.ok(Math.abs(p.end - 1) <= 0.01, `end ${p.end}`)
})

test('trailing silence too short to confirm is still not called speech', () => {
  // The tone stops at 0.9 and 100 ms of silence follows — under silenceMs, so
  // the fall never confirms. The phrase must still end at the fall, not run on
  // to the end of the file.
  const [ch] = blank(1)
  tone(ch, 0.3, 0.9, LOUD)
  const [p] = findPhrases([ch], SR)
  assert.ok(Math.abs(p.end - 0.9) <= 0.02, `end ${p.end} should be the fall at 0.9`)
})

test('a phrase that opens at sample zero starts at zero', () => {
  const [ch] = blank(2)
  tone(ch, 0, 0.5, LOUD)
  const [p] = findPhrases([ch], SR)
  assert.equal(p.start, 0)
})

test('silence throughout finds nothing', () => {
  assert.deepEqual(findPhrases(blank(2), SR), [])
})

test('empty audio finds nothing and does not throw', () => {
  assert.deepEqual(findPhrases([new Float32Array(0)], SR), [])
  assert.deepEqual(findPhrases([], SR), [])
})

test('no phrase runs past the end of the audio', () => {
  const [ch] = blank(1)
  tone(ch, 0, 1, LOUD)
  for (const p of findPhrases([ch], SR)) assert.ok(p.end <= 1 + 1e-9, `end ${p.end}`)
})

test('phrases come back in order and never overlap', () => {
  const [ch] = blank(6)
  for (const at of [0.5, 1.5, 2.5, 3.5, 4.5]) tone(ch, at, at + 0.3, LOUD)
  const found = findPhrases([ch], SR)
  assert.equal(found.length, 5)
  for (let i = 1; i < found.length; i++) {
    assert.ok(found[i].start >= found[i - 1].end, 'in order, no overlap')
  }
})

test('a longer silenceMs welds phrases a shorter one separates', () => {
  const [ch] = blank(3)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 1.3, 1.8, LOUD)      // a 300 ms pause
  assert.equal(findPhrases([ch], SR, { silenceMs: 140 }).length, 2)
  assert.equal(findPhrases([ch], SR, { silenceMs: 500 }).length, 1,
    'the knob the manual describes actually does that')
})

test('raising validDb past the audio finds nothing', () => {
  const [ch] = blank(2)
  tone(ch, 0.5, 1.5, -40)
  assert.equal(findPhrases([ch], SR, { validDb: -34 }).length, 0)
  assert.equal(findPhrases([ch], SR, { validDb: -50, silenceDb: -60 }).length, 1)
})

test('thresholds the wrong way round still terminate and stay in bounds', () => {
  // Nothing stops a user typing silence above valid. It must not hang, throw,
  // or emit a span outside the audio.
  const [ch] = blank(2)
  tone(ch, 0.5, 1.5, LOUD)
  const found = findPhrases([ch], SR, { silenceDb: -10, validDb: -60 })
  for (const p of found) {
    assert.ok(p.start >= 0 && p.end <= 2 + 1e-9 && p.end > p.start, JSON.stringify(p))
  }
})

// ── Gaps, for Delete Silence ────────────────────────────────────────────────

test('gaps are the complement of the phrases, ends included', () => {
  assert.deepEqual(gapsBetween([{ start: 1, end: 2 }], 3), [
    { start: 0, end: 1 },
    { start: 2, end: 3 },
  ])
})

test('a phrase flush to both ends leaves no gaps', () => {
  assert.deepEqual(gapsBetween([{ start: 0, end: 3 }], 3), [])
})

test('no phrases means the whole span is one gap', () => {
  assert.deepEqual(gapsBetween([], 3), [{ start: 0, end: 3 }])
})

test('phrases and gaps tile the span exactly', () => {
  const [ch] = blank(5)
  tone(ch, 0.5, 1.0, LOUD)
  tone(ch, 2.0, 3.0, LOUD)
  const phrases = findPhrases([ch], SR)
  const total = phrases.reduce((a, p) => a + (p.end - p.start), 0)
    + gapsBetween(phrases, 5).reduce((a, g) => a + (g.end - g.start), 0)
  assert.ok(Math.abs(total - 5) < 1e-6, `tiled to ${total}, not 5`)
})

// ── Adjust Selection to Phrase ──────────────────────────────────────────────

test('bounds span every phrase, ignoring silence outside them', () => {
  assert.deepEqual(
    phraseBounds([{ start: 1, end: 2 }, { start: 3, end: 4 }]),
    { start: 1, end: 4 })
})

test('bounds of nothing is null, so the caller can say so', () => {
  // Not {0,0}: collapsing the selection to nothing would be a silent wrong
  // answer where "no audio in the selection" is the honest one.
  assert.equal(phraseBounds([]), null)
})

// ── Find Levels ─────────────────────────────────────────────────────────────

test('Find Levels puts silence above the floor and valid below the speech', () => {
  const got = suggestLevels({ noiseFloorDb: -60, rmsDb: -20, noiseFloorUnclear: false })
  assert.equal(got.silenceDb, -54)   // floor + 6
  assert.equal(got.validDb, -34)     // speech − 14
  assert.equal(got.unclear, false)
  assert.ok(got.validDb > got.silenceDb, 'and in the order the trigger needs')
})

test('a file with no clear pause is reported as unclear, not silently guessed', () => {
  const got = suggestLevels({ noiseFloorDb: -26, rmsDb: -20, noiseFloorUnclear: true })
  assert.equal(got.unclear, true)
})

test('crossing suggestions are pushed apart, never clamped together', () => {
  // floor −26 → silence −20; speech −20 → valid −34. Suggestions crossed.
  const got = suggestLevels({ noiseFloorDb: -26, rmsDb: -20 })
  assert.ok(got.validDb - got.silenceDb >= 5,
    `kept ${got.validDb - got.silenceDb} dB of band`)
  assert.ok(got.validDb > got.silenceDb)
})

test('Find Levels needs real figures', () => {
  assert.equal(suggestLevels(null), null)
  assert.equal(suggestLevels({ noiseFloorDb: null, rmsDb: -20 }), null)
  assert.equal(suggestLevels({ noiseFloorDb: -Infinity, rmsDb: -20 }), null,
    'a digitally silent region suggests nothing')
})

test('suggested levels stay inside the fields\' own range', () => {
  const got = suggestLevels({ noiseFloorDb: -120, rmsDb: -100 })
  assert.ok(got.silenceDb >= PHRASE_LIMITS.silenceDb.min)
  assert.ok(got.validDb >= PHRASE_LIMITS.validDb.min)
})

test('suggested levels actually find the phrases in the file they came from', () => {
  // The end-to-end claim Find Levels makes: scan, accept, and the detector
  // works. Shaped so the "floor" and "speech" are what the suggestion sees.
  const [ch] = blank(4)
  for (let i = 0; i < ch.length; i++) ch[i] = (Math.random() * 2 - 1) * dbToGain(-60)
  tone(ch, 0.5, 1.2, -20)
  tone(ch, 2.0, 3.0, -20)
  const got = suggestLevels({ noiseFloorDb: -60, rmsDb: -23, noiseFloorUnclear: false })
  const found = findPhrases([ch], SR, got)
  assert.equal(found.length, 2, `found ${JSON.stringify(found)}`)
  assert.ok(Math.abs(found[0].start - 0.5) < 0.05)
  assert.ok(Math.abs(found[1].end - 3.0) < 0.05)
})

// ── Block length at an awkward sample rate ──────────────────────────────────
// ⚠ FOUND IN THE BROWSER, NOT HERE. Every test above runs at 48 kHz, where
// 0.005 × 48000 is exactly 240 samples, so a block really is 5 ms and an index
// → seconds conversion through `blockMs / 1000` is right by accident. At
// 44.1 kHz the block rounds to 220 samples = 4.9887 ms and that conversion
// drifts 0.23 % — 2.3 ms a second, ~1.4 s over a ten-minute chapter, every
// phrase in the back half of a file reported late. These pin the real rate.

const SR441 = 44100

function tone441Into(ch, fromS, toS, db, freq = 200) {
  const amp = dbToGain(db) * Math.SQRT2
  for (let i = Math.round(fromS * SR441); i < Math.round(toS * SR441); i++) {
    ch[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR441)
  }
}

function tone441(ch, fromS, toS, db, freq = 200) {
  const amp = dbToGain(db) * Math.SQRT2
  for (let i = Math.round(fromS * SR441); i < Math.round(toS * SR441); i++) {
    ch[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR441)
  }
}

test('at 44.1 kHz a phrase late in the file is still found at the right time', () => {
  const ch = new Float32Array(Math.round(20 * SR441))
  tone441(ch, 18, 19, LOUD)
  const [p] = findPhrases([ch], SR441)
  // The drift was +0.23 %: at 18 s that is ~41 ms, far outside one block.
  assert.ok(Math.abs(p.start - 18) < 0.01, `start ${p.start}, expected ~18`)
  assert.ok(Math.abs(p.end - 19) < 0.01, `end ${p.end}, expected ~19`)
})

test('at 44.1 kHz the drift does not accumulate across a long file', () => {
  const ch = new Float32Array(Math.round(60 * SR441))
  const at = [5, 20, 40, 55]
  for (const a of at) tone441(ch, a, a + 0.5, LOUD)
  const found = findPhrases([ch], SR441)
  assert.equal(found.length, at.length)
  found.forEach((p, i) => {
    // Under the bug the last of these came back ~127 ms early in reported time.
    assert.ok(Math.abs(p.start - at[i]) < 0.01,
      `phrase ${i} at ${p.start}, expected ~${at[i]}`)
  })
})

test('the duration qualifiers behave the same at both rates', () => {
  // needValid/needSilence are block COUNTS, so they are derived from the real
  // block length too — otherwise 25 ms means a different number of blocks at
  // each rate and the two disagree about the same burst.
  //
  // ⚠ ASSERTED WITH A MARGIN, because ±1 block is the honest precision: an
  // unaligned burst leaves a partial block at each end, and a partial block's
  // RMS still clears a threshold 20 dB down. A first version of this test
  // demanded that 20 ms fail a 25 ms setting; it passes at 48 kHz only because
  // 1.0 s lands exactly on a block boundary there, and a burst 5 ms under the
  // threshold is inside the tolerance either way. See blockSamples.
  for (const sr of [SR, SR441]) {
    const mk = (fromS, toS) => {
      const c = new Float32Array(Math.round(2 * sr))
      const amp = dbToGain(LOUD) * Math.SQRT2
      for (let i = Math.round(fromS * sr); i < Math.round(toS * sr); i++) {
        c[i] = amp * Math.sin((2 * Math.PI * 200 * i) / sr)
      }
      return [c]
    }
    // Comfortably over and comfortably under the 25 ms default, by more than
    // the ±1 block the grid can cost.
    assert.equal(findPhrases(mk(1.0, 1.06), sr).length, 1, `60 ms should qualify at ${sr}`)
    assert.equal(findPhrases(mk(1.0, 1.01), sr).length, 0, `10 ms should not at ${sr}`)
  }
})

test('a burst either side of the threshold is decided within one block', () => {
  // The precision claim itself, stated as a bound rather than assumed.
  const blockMs = 1000 * Math.round(0.005 * SR441) / SR441
  for (const lenMs of [10, 15, 40, 60]) {
    const c = new Float32Array(Math.round(2 * SR441))
    tone441Into(c, 1.0, 1.0 + lenMs / 1000, LOUD)
    const found = findPhrases([c], SR441).length
    const expected = lenMs > 25 ? 1 : 0
    if (found !== expected) {
      assert.ok(Math.abs(lenMs - 25) <= blockMs,
        `${lenMs} ms came out ${found}: only allowed within one ${blockMs.toFixed(2)} ms block of 25`)
    }
  }
})

test('every reported edge lands on a real block boundary of that rate', () => {
  const ch = new Float32Array(Math.round(10 * SR441))
  tone441(ch, 3, 6, LOUD)
  const blockS = Math.round(0.005 * SR441) / SR441   // 220 / 44100
  for (const p of findPhrases([ch], SR441)) {
    for (const t of [p.start, p.end]) {
      const blocks = t / blockS
      assert.ok(Math.abs(blocks - Math.round(blocks)) < 1e-6,
        `${t} is not a whole number of ${blockS}s blocks`)
    }
  }
})

// ── Beats ───────────────────────────────────────────────────────────────────
// Cool Edit's Auto-Cue offers "Find Beats and Mark" beside "Find Phrases and
// Mark", and it is a SEPARATE rise detector (Decibel Rise, Rise Time). These
// do not claim to replace it — a true transient slicer does, in
// dsp/transientDetect.js. What they pin is the useful overlap and, more
// importantly, where this detector STOPS: it finds hits that silence
// separates, and cannot find hits that nothing separates.

/** A drum-loop-ish signal: a short decaying hit every `beatS`, over a floor. */
function drumLoop(beats, beatS, hitS = 0.06) {
  const n = Math.round(beats * beatS * SR)
  const ch = new Float32Array(n)
  let seed = 11
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1
  for (let i = 0; i < n; i++) ch[i] = rnd() * dbToGain(-66)
  for (let k = 0; k < beats; k++) {
    const at = Math.round(k * beatS * SR)
    for (let i = 0; i < Math.round(hitS * SR); i++) {
      const env = Math.exp(-i / (0.012 * SR))
      ch[at + i] += env * 0.6 * Math.sin((2 * Math.PI * 90 * i) / SR) + env * 0.25 * rnd()
    }
  }
  return [ch]
}

test('the same scan marks every beat of a drum loop, at the SPEECH defaults', () => {
  // 120 BPM: a hit every 0.5 s. A 60 ms hit with a 440 ms gap clears both of
  // the manual's speech qualifiers. Useful on a clean loop, and the reason
  // this is worth knowing is the next test, not a substitute for slicing.
  const found = findPhrases(drumLoop(8, 0.5), SR)
  assert.equal(found.length, 8)
  found.forEach((p, k) => assert.ok(Math.abs(p.start - k * 0.5) < 0.01,
    `beat ${k} at ${p.start}, expected ${k * 0.5}`))
})

test('shortening the two durations tightens it onto fast hits', () => {
  // 16ths at 150 BPM: a hit every 100 ms. Past the 140 ms silence default the
  // gaps are too short to split, so the whole bar reads as one phrase — and
  // the fields the manual gives the user are what fix it.
  const fast = drumLoop(8, 0.1, 0.03)
  assert.equal(findPhrases(fast, SR).length, 1, 'the defaults weld fast hits')
  assert.equal(
    findPhrases(fast, SR, { silenceMs: 30, validMs: 5, silenceDb: -45, validDb: -30 }).length,
    8, 'shorter durations separate them')
})

test('beats with no silence between them are NOT found, and that is a real limit', () => {
  // A kick under a sustained bassline: the level never falls below the silence
  // threshold, so a level detector reports one phrase however it is tuned.
  // Finding these needs onset or tempo analysis, which this has not got and
  // neither had Cool Edit's.
  const [ch] = drumLoop(8, 0.5)
  for (let i = 0; i < ch.length; i++) {
    ch[i] += dbToGain(-24) * Math.SQRT2 * Math.sin((2 * Math.PI * 55 * i) / SR)
  }
  for (const s of [{}, { silenceMs: 20, validMs: 5 }, { silenceDb: -20, validDb: -15 }]) {
    assert.ok(findPhrases([ch], SR, s).length < 8,
      `tuning cannot separate hits over a sustained tone: ${JSON.stringify(s)}`)
  }
})
