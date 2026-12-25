/**
 * The stairs fitter: what it can recover from a staircase, and what it cannot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slow } from '../slow.js'
import { PLANS, runKernel } from '../../scripts/fet-ballistics.mjs'
import { buildProbe } from '../../scripts/lib/probeStimulus.js'
import { inputDriveDbForKnob, FET1176Kernel } from '../../src/audio/fet1176Processor.js'
import {
  fitStatic, stairCurve, grForLevel, ratioForSlope, knobsFromName, ourFit,
  KNEE_MIN_DB, KNEE_FLOOR_DB, kneeFloorFor,
} from '../../scripts/fet-stairs.mjs'

const SR = 96000
const plan = PLANS['stairs.wav']()
let cachedStim = null
const stim = () => (cachedStim ||= buildProbe(plan, SR))

const cache = new Map()
function fitFor(ratio, inputDrive = 50, extra = null) {
  const key = `${ratio}:${inputDrive}:${extra ? JSON.stringify(extra) : ''}`
  if (!cache.has(key)) {
    const { y } = runKernel(stim().x, SR, {
      inputDrive, ratio, attack: 1, release: 7, fetDrive: 0, ...extra,
    })
    cache.set(key, fitStatic(stairCurve(y, plan, stim(), SR, 0)))
  }
  return cache.get(key)
}

/**
 * The law turned OFF: one fixed knee at every drive, which is what this kernel
 * did before FETish's stairs captures replaced `RATIO_KNEE_DB`. Every control
 * below runs through this, because a control has to hold the thing it is
 * controlling for FIXED — see the note on the first of them.
 */
const FIXED_KNEE = { kneeAtRefDb: 10, kneeDriveSlope: 0 }

test('the fit describes the curve it was given', () => {
  for (const ratio of ['4', '20']) {
    assert.ok(fitFor(ratio).rms < 0.15, `ratio ${ratio}: rms ${fitFor(ratio).rms}`)
  }
})

/**
 * ⚠ THE STAIRCASE DOES NOT MEASURE THE STATIC LAW, so this does NOT assert the
 * fitted slope equals the true one. At the slowest attack — which the protocol
 * requires, since a fast one leaves the gain tracking |sin| within the cycle
 * with no settled value at all — the gain never reaches the per-peak static
 * target, and the fitted slope comes back a few percent high by construction.
 * What makes the instrument usable anyway is that the bias is nearly CONSTANT:
 * +3.12 / +3.39 / +3.29 / +2.71 % across the four buttons. It therefore cancels
 * in comparisons, which is the only place absolute slope is ever used.
 */
test('the slope bias is real, consistent, and in one direction', () => {
  const rows = [['4', 4], ['8', 8], ['12', 12], ['20', 20]]
    .map(([k, r]) => ({ fitted: fitFor(k).slope, truth: 1 - 1 / r }))
  for (const { fitted, truth } of rows) {
    const bias = fitted / truth - 1
    assert.ok(bias > 0, 'the attack lag can only ever read the law short, never long')
    assert.ok(bias < 0.06, `bias ${(bias * 100).toFixed(2)} % is larger than the measured band`)
  }
  const biases = rows.map(r => r.fitted / r.truth - 1)
  assert.ok(Math.max(...biases) - Math.min(...biases) < 0.02,
    'the bias must stay near-constant, or it will not cancel in a comparison')
})

/**
 * ⚠ THIS IS THE PROPERTY EVERY COMPARISON RESTS ON, and it is why the fit is
 * parameterised on slope. On ratio the same captures came back 4.44 / 14.44 /
 * 13.74 / 20.0 — not monotone, because 1/(1-slope) amplifies a few percent of
 * slope into tens of percent of ratio and swamps the search resolution.
 */
test('the fitted slope is monotone in the true ratio', () => {
  const s = ['4', '8', '12', '20'].map(r => fitFor(r).slope)
  for (let i = 1; i < s.length; i++) {
    assert.ok(s[i] > s[i - 1], `not monotone at ${i}: ${s.map(v => v.toFixed(4)).join(' / ')}`)
  }
})

/**
 * ⚠ THRESHOLD AND DRIVE ARE NOT SEPARABLE, so only the DIFFERENCE is a
 * measurement. Two Input positions must move the effective threshold by exactly
 * the drive between them; the absolute value means nothing on its own.
 */
test('an Input change comes back as a threshold difference, exactly', () => {
  const got = fitFor('4', 40).effThresholdDb - fitFor('4', 70).effThresholdDb
  const want = inputDriveDbForKnob(70) - inputDriveDbForKnob(40)
  assert.ok(Math.abs(got - want) < 0.6, `recovered ${got.toFixed(2)} dB against ${want.toFixed(2)}`)
})

test('the law is evaluated with a knee, not a corner', () => {
  const law = { effThresholdDb: -20, slope: 0.75, kneeDb: 10 }
  assert.equal(grForLevel(-30, law), 0, 'well below the knee is untouched')
  assert.ok(grForLevel(-20, law) > 0 && grForLevel(-20, law) < 0.75 * 5,
    'at the threshold the knee is in force, so less than the full slope')
  assert.ok(Math.abs(grForLevel(0, law) - 0.75 * 20) < 1e-9, 'well above it is linear')
})

test('ratio is derived from slope and says so at the limit', () => {
  assert.ok(Math.abs(ratioForSlope(0.75) - 4) < 1e-9)
  assert.equal(ratioForSlope(1), Infinity)
})

test('the filename carries the ratio button and the Input position', () => {
  assert.deepEqual(knobsFromName('fetish_stairs_r4_I3.wav'),
    { ratio: '4', input: 3, plan: 'stairs.wav' })
  assert.deepEqual(knobsFromName('cla76_stairs_rall_I2.wav'),
    { ratio: 'all', input: 2, plan: 'stairs.wav' })
  assert.equal(knobsFromName('fetish_stairs.wav').unparsed, true)
})

/**
 * ⚠ THE CONTROL FOR THE COLLAPSE VERDICT, AND WITHOUT IT THAT VERDICT IS AN
 * OPINION. The fitter reported FETish's knee widening 5.01 dB across its four
 * Input positions and called it a property of the reference. That is only worth
 * saying if the instrument reads a KNOWN-fixed knee as fixed across the same
 * span.
 *
 * ⚠ IT MUST NOW PIN THE KNEE EXPLICITLY, because the shipping kernel's knee is
 * no longer fixed — the verdict this control licensed is what replaced
 * `RATIO_KNEE_DB` with a drive law. Running it against the default would be the
 * control measuring the thing it exists to rule out, and it would pass for the
 * wrong reason or fail for a reason that is not the instrument's.
 */
test('a knee that is fixed by construction reads as fixed across the Input range', () => {
  const knees = [30, 44.5, 71.5, 88].map(d => fitFor('4', d, FIXED_KNEE).kneeDb)
  const spread = Math.max(...knees) - Math.min(...knees)
  assert.ok(spread < 0.5,
    `our fixed knee wobbled ${spread.toFixed(2)} dB across a 25 dB drive span: ` +
    `${knees.map(k => k.toFixed(2)).join(' / ')} — the collapse verdict cannot be trusted`)
})

/**
 * ...and the shipping kernel does the opposite, which is the finding itself.
 * Same fitter, same drives, law on: the knee has to grow, and monotonically.
 */
test('the shipping knee widens with the Input knob, as FETish\'s does', () => {
  const knees = [30, 44.5, 71.5, 88].map(d => fitFor('4', d).kneeDb)
  for (let i = 1; i < knees.length; i++) {
    assert.ok(knees[i] > knees[i - 1],
      `not monotone at ${i}: ${knees.map(k => k.toFixed(2)).join(' / ')}`)
  }
  assert.ok(knees[3] - knees[0] > 1,
    `the law is barely doing anything: ${(knees[3] - knees[0]).toFixed(2)} dB of growth`)
})

/**
 * ⚠ THE KNEE IS A FUNCTION OF THE KNOB, NOT OF THE ALIGNED DRIVE, and this is
 * the test that says so. `inputAlignDb` exists to make a knob position deliver
 * the same reduction on a quiet file as on a hot one; if it also widened the
 * knee, the two files would reach the same overshoot through different curves
 * and the quiet one would compress softer — the level dependence alignment was
 * built to remove, reintroduced one level down. See `kneeDbForDrive`.
 */
test('the alignment offset moves the reduction but never the knee', () => {
  /**
   * ⚠ THE KNEE HALF IS ASSERTED ON THE KERNEL, NOT THROUGH THE FITTER, because
   * the claim is exact and the measurement is not: a +12 dB offset deepens the
   * reduction, and the fitter's own attack-lag bias moves ~0.1 dB with depth
   * (the control above bounds it at 0.22 over 25 dB). Fitting both sides would
   * test the instrument's noise floor and call it the kernel's behaviour.
   */
  const kneeAt = (inputAlignDb) => {
    const k = new FET1176Kernel(SR)
    k.setParams({ inputDrive: 50, ratio: '4', inputAlignDb })
    return k.kneeDb
  }
  assert.equal(kneeAt(12), kneeAt(0), 'the offset must not reach the knee at all')
  assert.equal(kneeAt(-12), kneeAt(0))

  // ...and it must still reach the detector, or it is not doing its job.
  const plain = fitFor('4', 50)
  const aligned = fitFor('4', 50, { inputAlignDb: 12 })
  assert.ok(plain.effThresholdDb - aligned.effThresholdDb > 10,
    'the offset never reached the effective threshold')
})

/**
 * ⚠ AND THE SLOPE MUST COLLAPSE, which is the additive model itself: above the
 * knee, drive and level add in dB, so a drive change moves the curve sideways
 * and does not tilt it.
 */
test('slope is invariant under Input, which is the additive model', () => {
  const slopes = [30, 44.5, 71.5, 88].map(d => fitFor('4', d, FIXED_KNEE).slope)
  const spread = Math.max(...slopes) - Math.min(...slopes)
  assert.ok(spread < 0.01, `slope moved ${spread.toFixed(4)} across the drive span`)
})

/**
 * ⚠ AND WITH THE LAW ON THE COLLAPSE IS NO LONGER EXACT — a consequence of the
 * knee law worth stating rather than discovering. Above the knee drive and level
 * still add in dB, so the curve still moves sideways; but the knee itself now
 * changes width with drive, so the four curves no longer lie on top of one
 * another through the bend, and a JOINT fit of (threshold, slope, knee) lets
 * that leak into the slope estimate. It stays small — this bounds it — and the
 * additive model is unharmed above the knee, which is where it is a claim.
 */
test('the knee law perturbs the collapse, and only slightly', () => {
  const spreadOf = (extra) => {
    const slopes = [30, 44.5, 71.5, 88].map(d => fitFor('4', d, extra).slope)
    return Math.max(...slopes) - Math.min(...slopes)
  }
  const withLaw = spreadOf(null)
  assert.ok(withLaw > spreadOf(FIXED_KNEE),
    'if the law cost nothing here, it is not reaching the fit at all')
  assert.ok(withLaw < 0.05, `the law tilted the fitted slope by ${withLaw.toFixed(4)}`)
})

/**
 * ⚠ THE DIFF COLUMN ONLY CANCELS THE ATTACK BIAS IF BOTH SIDES SHARE AN ATTACK,
 * AND THIS IS THE MEASUREMENT THAT SAYS SO. The fitted static curve moves with
 * the attack dial, because a slower attack lags further behind the per-peak
 * target and reads the law steeper. FETish's slowest attack sits near ours so
 * the subtraction is sound there; CLA-76's dial 1 measures ~5688 us against our
 * ~2200, beyond our slowest, so its slope is inflated by an amount the
 * subtraction cannot remove.
 */
test('the fitted static curve depends on the attack dial', () => {
  const at = (attack) => {
    const { y } = runKernel(stim().x, SR, { inputDrive: 50, ratio: '4', attack, release: 7, fetDrive: 0 })
    return fitStatic(stairCurve(y, plan, stim(), SR, 0))
  }
  const slow = at(1).slope, fast = at(4).slope
  assert.ok(slow > fast, 'a slower attack must read the law steeper, not shallower')
  assert.ok(slow - fast > 0.005,
    `the dependence must stay visible; got ${(slow - fast).toFixed(4)} — if this ever` +
    ' goes to zero the diff column has become unconditionally safe and this comment is wrong')
})

/**
 * ⚠ A PARAMETER ON ITS BOUND IS NOT A READING. Twelve of twenty CLA-76 captures
 * returned a knee at or below the old 0.5 dB floor and were printed as though
 * they were measurements.
 */
test('a knee driven to the bound is flagged rather than reported', () => {
  // A hard corner: no knee at all, which the parameterisation cannot express.
  const pts = []
  for (let level = -45; level <= -3; level += 3) {
    pts.push({ levelDb: level, grDb: level > -20 ? 0.75 * (level + 20) : 0 })
  }
  const fit = fitStatic(pts)
  assert.equal(fit.kneeAtBound, true, 'a corner must be flagged, not returned as a narrow knee')
  assert.ok(fit.kneeDb >= KNEE_MIN_DB)
})

/**
 * ⚠⚠ THE KNEE FLOOR IS THE INSTRUMENT'S, NOT THE SEARCH'S, and the old
 * `kneeAtBound` flag tested the wrong one — so it never fired on the readings
 * that most needed it. CLA-76's all-buttons captures came back at 0.13 / 0.50 /
 * 0.17 dB and were printed as measurements; our own kernel cannot produce a
 * reading that low for ANY true knee, which is what makes them unresolved
 * rather than sharp.
 */
test('the fitter cannot distinguish knees below its floor, which is why the flag exists', () => {
  const fitted = [0.3, 0.6, 1, 2].map(k => fitFor('4', 50, { kneeAtRefDb: k, kneeDriveSlope: 0 }).kneeDb)
  const spread = Math.max(...fitted) - Math.min(...fitted)
  assert.ok(spread < 0.05,
    `four different laws must read back as one number; got ${fitted.map(v => v.toFixed(2)).join(' / ')}`)
  assert.ok(fitted[0] > 2,
    'and that number must be well above the true knees, or there is nothing to warn about')
})

test('a knee under the floor is flagged unresolved, and one above it is not', () => {
  const { y } = runKernel(stim().x, SR,
    { inputDrive: 50, ratio: '4', attack: 1, release: 7, fetDrive: 0, kneeAtRefDb: 0.6, kneeDriveSlope: 0 })
  const pts = stairCurve(y, plan, stim(), SR, 0)
  const floor = kneeFloorFor('stairs.wav', 1)
  assert.equal(fitStatic(pts, { kneeFloorDb: floor }).kneeUnresolved, true)
  // The same curve read against a floor it clears is a reading, not a warning.
  assert.equal(fitStatic(pts, { kneeFloorDb: 1 }).kneeUnresolved, false)
  // No floor given, no claim either way — null, not false.
  assert.equal(fitStatic(pts).kneeUnresolved, null)
})

/**
 * ⚠⚠ THE PROTOCOL'S "ATTACK SLOWEST, ALWAYS" IS BACKWARDS FOR THE STATIC CURVE,
 * and this is the measurement that says so. Every capture taken so far used
 * dial 1, which is the worst setting for every quantity this fitter reports.
 */
test('the fastest attack reads the static curve better on every axis', () => {
  const at = (attack, kneeAtRefDb) => fitFor('4', 50, { attack, kneeAtRefDb, kneeDriveSlope: 0 })
  const slow = at(1, 8)
  const fast = at(7, 8)
  assert.ok(Math.abs(fast.kneeDb - 8) < Math.abs(slow.kneeDb - 8),
    `knee: fast ${fast.kneeDb.toFixed(2)} vs slow ${slow.kneeDb.toFixed(2)} against a true 8`)
  assert.ok(Math.abs(fast.slope - 0.75) < Math.abs(slow.slope - 0.75),
    `slope: fast ${fast.slope.toFixed(4)} vs slow ${slow.slope.toFixed(4)} against a true 0.7500`)
  assert.ok(fast.rms < slow.rms, `rms: fast ${fast.rms.toFixed(3)} vs slow ${slow.rms.toFixed(3)}`)
  // And the floor table has to agree with what the fitter actually does.
  assert.ok(kneeFloorFor('stairs.wav', 7) < kneeFloorFor('stairs.wav', 1))
})

test('the floor table defaults to the worst case rather than to nothing', () => {
  assert.equal(kneeFloorFor('stairs.wav', 1), KNEE_FLOOR_DB['stairs.wav'][1])
  assert.equal(kneeFloorFor('stairs.wav', 7), KNEE_FLOOR_DB['stairs.wav'][7])
  // An undialled or unknown attack must not silently read as "no floor".
  assert.equal(kneeFloorFor('stairs.wav', 4), KNEE_FLOOR_DB['stairs.wav'][1])
  assert.equal(kneeFloorFor('who-knows.wav', 1), KNEE_FLOOR_DB['stairs.wav'][1])
})

/**
 * ⚠ ALL-BUTTONS WAS EXCLUDED FROM THE DIFF COLUMN, so CLA-76's four
 * all-buttons captures were never placed next to our own kernel — which is
 * exactly where ALL_KNEE_DB = 16 showed up as wrong.
 *
 * ⚠⚠ AND NOW THAT IT IS 1.52 THE READBACK CANNOT SEE IT. The instrument's own
 * knee floor at attack dial 1 is 4.32 dB and a 1.52 dB knee reads back 4.55 —
 * the attack rounds the corner and the fit recovers the rounding, not the knee.
 * This test therefore pins the FLOOR BEHAVIOUR rather than a width. It is also
 * why the refit fits the knee against the fine captures' SHAPE and not against
 * this number, and why `ALL_KNEE_DB` is a bound rather than a measurement.
 *
 * ⚠ NOTE `kneeUnresolved` IS FALSE HERE AND THAT IS A GAP, NOT A VERDICT. The
 * flag is a simple `fitted <= floor` test, so a knee far BELOW the floor that
 * reads back a quarter of a dB ABOVE it escapes the warning. 4.55 against 4.32
 * is exactly that case. The flag is left as it is — it is right about every
 * reading at or under the floor — but it must not be read as "resolved".
 */
test('all-buttons is a fittable setting, not one to skip', () => {
  const f = ourFit('all', SR, plan, stim(), 50, { attack: 1 }, 'stairs.wav')
  assert.ok(f.rms < 0.1, `our all-buttons curve must fit; rms ${f.rms}`)
  assert.ok(f.kneeDb < 8 && f.kneeDb > 3,
    `a 1.52 dB knee must read back near the 4.32 floor, not above it; got ${f.kneeDb.toFixed(2)}`)
  // Within a dB of the floor: the reading is the attack's rounding, not the knee.
  assert.ok(Math.abs(f.kneeDb - kneeFloorFor('stairs.wav', 1)) < 1,
    `the readback must sit at the instrument floor; got ${f.kneeDb.toFixed(2)}`)
  assert.deepEqual(knobsFromName('cla76_stairs_rall_I2.wav'),
    { ratio: 'all', input: 2, plan: 'stairs.wav' })
})

test('the fine staircase is routed by its filename, never guessed', () => {
  assert.equal(knobsFromName('fetish_stairsfine_r4_I3.wav').plan, 'stairs-fine.wav')
  assert.equal(knobsFromName('fetish_stairs-fine_r4_I3.wav').plan, 'stairs-fine.wav')
  assert.equal(knobsFromName('fetish_stairs_r4_I3.wav').plan, 'stairs.wav')
})

/**
 * ⚠⚠ `stairDepths` IS A SPEED PATH AND MUST BE BIT-IDENTICAL TO THE ANALYSIS IT
 * REPLACED. `analyseBurst` re-traces the whole capture per event — quadratic on
 * a 34-step staircase, 6.5 s a curve, hours for a fit that renders one curve per
 * candidate. Tracing once fixes that, and would be worthless if it also changed
 * the numbers: both the reference and our own kernel go through `stairCurve`, so
 * a fork here puts the two sides on different instruments, which is the one
 * thing every measurement in this re-tune depends on not happening.
 */
test('the fast staircase path is identical to the analysis it replaced', slow, async () => {
  const { analyseCapture, stairDepths } = await import('../../scripts/fet-ballistics.mjs')
  for (const ratio of ['4', 'all']) {
    const { y } = runKernel(stim().x, SR,
      { inputDrive: 60, ratio, attack: 1, release: 7, fetDrive: 0 })
    const slow = analyseCapture(y, plan, stim(), SR, 0)
      .filter(b => Number.isFinite(b.depthDb)).map(b => b.depthDb)
    const fast = stairDepths(y, plan, stim(), SR, 0).map(b => b.depthDb)
    assert.equal(fast.length, slow.length, `ratio ${ratio}: different number of steps`)
    assert.deepEqual(fast, slow, `ratio ${ratio}: the fast path changed the numbers`)
  }
})
