// Timeline edits on a timeline whose segment edges carry float rounding.
//
// After a few cuts, a segment split at a selection edge ends ~1e-14 s away from
// that edge (its end is outputStart + (sourceEnd − sourceStart), rounded
// differently from the time it was split at). The old "fully inside" tests
// compared edges exactly, so a Cut there removed nothing while still reporting
// "Cut to clipboard", and an Apply's render was never spliced in. These run
// many seeded edit sequences and check each operation did what it says.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deleteRegion, getTimelineDuration, getSegmentDuration, segmentsWithin,
  replaceRegionWithBuffer, silenceRegion, insertSegments, trimToSelection,
  trimBefore, trimAfter,
} from '../../src/audio/operations.js'
import { namedSource } from '../helpers/sources.js'

const TOL = 1e-9

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A timeline after `cuts` random cuts, plus the random source used. */
function editedTimeline(seed, cuts = 8) {
  const r = rng(seed)
  const dur = 30 + r() * 600
  let segs = [{ id: 'a', sourceBufferId: namedSource('src', {}), sourceStart: 0, sourceEnd: dur, outputStart: 0 }]
  for (let k = 0; k < cuts; k++) {
    const d = getTimelineDuration(segs)
    const s = r() * d * 0.9
    segs = deleteRegion(segs, s, s + r() * (d - s) * 0.2)
  }
  return { segs, r }
}

function randomRegion(segs, r) {
  const d = getTimelineDuration(segs)
  const s = r() * d * 0.9
  return [s, s + 0.01 + r() * (d - s) * 0.2]
}

test('cut removes exactly the selection after earlier cuts', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const { segs, r } = editedTimeline(seed)
    for (let k = 0; k < 10; k++) {
      const [s, e] = randomRegion(segs, r)
      const before = getTimelineDuration(segs)
      const clip = segmentsWithin(segs, s, e)
      const clipDur = clip.reduce((sum, seg) => sum + getSegmentDuration(seg), 0)
      assert.ok(Math.abs(clipDur - (e - s)) < TOL, `seed ${seed}: clipboard ${clipDur} for ${e - s}`)
      const out = deleteRegion(segs, s, e)
      assert.ok(Math.abs((before - getTimelineDuration(out)) - (e - s)) < TOL, `seed ${seed}: cut did not remove the selection`)
    }
  }
})

test('an apply always lands its render, at the same length', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const { segs, r } = editedTimeline(seed)
    const [s, e] = randomRegion(segs, r)
    const out = replaceRegionWithBuffer(segs, s, e, 'new')
    assert.equal(out.filter(seg => seg.sourceBufferId === 'new').length, 1, `seed ${seed}`)
    assert.ok(Math.abs(getTimelineDuration(out) - getTimelineDuration(segs)) < TOL, `seed ${seed}`)
    const sil = silenceRegion(segs, s, e)
    assert.equal(sil.filter(seg => seg.sourceBufferId === null).length, 1, `seed ${seed}`)
    assert.ok(Math.abs(getTimelineDuration(sil) - getTimelineDuration(segs)) < TOL, `seed ${seed}`)
  }
})

test('paste and trims keep every segment on the right side', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const { segs, r } = editedTimeline(seed)
    const d = getTimelineDuration(segs)
    const [s, e] = randomRegion(segs, r)
    const clip = segmentsWithin(segs, s, e).map(seg => ({ ...seg, outputStart: seg.outputStart - s }))
    // Paste at an existing segment edge, where rounding bites hardest.
    const at = segs[Math.floor(r() * segs.length)].outputStart
    const pasted = insertSegments(segs, at, clip)
    assert.ok(Math.abs(getTimelineDuration(pasted) - (d + (e - s))) < TOL, `seed ${seed}: paste`)
    assert.ok(Math.abs(getTimelineDuration(trimToSelection(segs, s, e)) - (e - s)) < TOL, `seed ${seed}: trim`)
    assert.ok(Math.abs(getTimelineDuration(trimBefore(segs, s)) - (d - s)) < TOL, `seed ${seed}: trim before`)
    assert.ok(Math.abs(getTimelineDuration(trimAfter(segs, e)) - e) < TOL, `seed ${seed}: trim after`)
  }
})
