import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { istftBins, stftBins, wpeBin, wpeBins, wpeChannel, WPE_STRENGTHS } from '../../src/audio/dsp/wpe.js'
import { rfftBinCount } from '../../src/audio/dsp/fft.js'
import {
  binRanges, blendDereverb, crossfadeWeight, dereverbChannels, planDereverbBlocks,
} from '../../src/audio/dereverbApply.js'

const SR = 44100

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32 - 0.5
  }
}

/**
 * A dry "voice": 120 ms bursts of a harmonic tone over noise every 0.5 s. The
 * wet version adds a room: direct sound, then an exponentially decaying noise
 * tail from 30 ms, T60 0.6 s, ~16 dB under the words. `lab` marks the words
 * (1) and the LATE gaps (0: 100 ms after a word ends, up to the next).
 *
 * ⚠ Single-channel WPE takes only ~1.5–2 dB off this room's late gaps — and
 * nara_wpe takes the same off the same signal (2.06 dB at MEDIUM), so the
 * bounds below are about direction, not depth. Exactness is the fixture's job.
 */
function roomScene(seconds = 4) {
  const n = seconds * SR
  const r = rng(7)
  const dry = new Float32Array(n)
  const lab = new Int8Array(n).fill(-1)
  for (let s = 0; s + 0.12 * SR < n; s += 0.5 * SR) {
    const f0 = 110 + 40 * r()
    for (let i = 0; i < 0.12 * SR; i++) {
      const t = i / SR
      const env = Math.sin((Math.PI * i) / (0.12 * SR))
      let v = 0
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / h
      dry[s + i] = 0.2 * env * (0.3 * v + r())
      lab[s + i] = 1
    }
    for (let i = Math.round(0.22 * SR); i < 0.5 * SR && s + i < n; i++) lab[s + i] = 0
  }
  const irLen = Math.round(0.8 * SR)
  const ir = new Float32Array(irLen)
  ir[0] = 1
  const decay = Math.log(1000) / 0.6
  for (let i = Math.round(0.03 * SR); i < irLen; i++) ir[i] = 0.08 * r() * Math.exp((-decay * i) / SR)
  const wet = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const d = dry[i]
    if (d === 0) continue
    const m = Math.min(irLen, n - i)
    for (let k = 0; k < m; k++) wet[i + k] += d * ir[k]
  }
  return { dry, wet, on: lab }
}

const db = v => 10 * Math.log10(v + 1e-30)
function energy(x, mask, want) {
  let e = 0
  for (let i = 0; i < x.length; i++) if (mask[i] === want) e += x[i] * x[i]
  return e
}

test('one bin matches nara_wpe (wpe_v8, statistics full)', () => {
  // test/dsp/wpeNaraFixture.json: a reverberant bin and nara_wpe's output for
  // it at taps 6, delay 2, 3 iterations (Y rounded to float32 first).
  const fx = JSON.parse(readFileSync(new URL('./wpeNaraFixture.json', import.meta.url), 'utf8'))
  const T = fx.yr.length
  const re = Float32Array.from(fx.yr)
  const im = Float32Array.from(fx.yi)
  wpeBin(re, im, 0, T, fx)
  let e = 0, s = 0
  for (let t = 0; t < T; t++) {
    e += (re[t] - fx.zr[t]) ** 2 + (im[t] - fx.zi[t]) ** 2
    s += fx.zr[t] ** 2 + fx.zi[t] ** 2
  }
  assert.ok(db(e / s) < -90, `${db(e / s).toFixed(1)} dB from nara`)
})

test('the STFT round trip is exact', () => {
  const r = rng(3)
  const x = Float32Array.from({ length: 5000 }, () => r())
  for (const cfg of [WPE_STRENGTHS.medium, WPE_STRENGTHS.strong]) {
    const F = rfftBinCount(cfg.size)
    const { re, im, frames } = stftBins(x, cfg, 0, F)
    const y = istftBins(re, im, frames, x.length, cfg)
    let err = 0
    for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(y[i] - x[i]))
    assert.ok(err < 1e-5, `round trip error ${err}`)
  }
})

test('a bin range computes exactly the bins of the whole STFT', () => {
  const r = rng(4)
  const x = Float32Array.from({ length: 6000 }, () => r())
  const cfg = WPE_STRENGTHS.light
  const all = wpeBins(x, cfg, 0, rfftBinCount(cfg.size))
  const part = wpeBins(x, cfg, 100, 140)
  for (let i = 0; i < part.re.length; i++) {
    assert.equal(part.re[i], all.re[100 * all.frames + i])
    assert.equal(part.im[i], all.im[100 * all.frames + i])
  }
})

test('WPE takes the room tail down in the gaps and leaves the words', () => {
  const { wet, on } = roomScene()
  const y = wpeChannel(wet, WPE_STRENGTHS.medium)
  const gapCut = db(energy(wet, on, 0)) - db(energy(y, on, 0))
  const wordCut = db(energy(wet, on, 1)) - db(energy(y, on, 1))
  assert.ok(gapCut > 1, `tail in the gaps only ${gapCut.toFixed(2)} dB down`)
  assert.ok(wordCut < 1.5, `words lost ${wordCut.toFixed(2)} dB`)
})

test('a dry signal comes through nearly untouched', () => {
  const { dry, on } = roomScene(3)
  const y = wpeChannel(dry, WPE_STRENGTHS.medium)
  const cut = db(energy(dry, on, 1)) - db(energy(y, on, 1))
  assert.ok(Math.abs(cut) < 1, `dry words moved ${cut.toFixed(2)} dB`)
})

test('the block plan covers the region and the crossfades sum to one', () => {
  assert.deepEqual(planDereverbBlocks(1000, SR), [{ from: 0, to: 1000 }])
  const n = 200 * SR
  const blocks = planDereverbBlocks(n, SR)
  assert.equal(blocks[0].from, 0)
  assert.equal(blocks.at(-1).to, n)
  for (let k = 1; k < blocks.length; k++) {
    assert.ok(blocks[k].from < blocks[k - 1].to, 'blocks overlap')
    assert.ok(blocks[k - 1].to - blocks[k].from <= 3 * SR + 1)
  }
  const O = 3 * SR
  for (const i of [0, O / 3, O / 2, (2 * O) / 3, O - 1]) {
    const g = crossfadeWeight(i, 0, O)
    assert.ok(g >= 0 && g <= 1)
  }
  assert.equal(crossfadeWeight(0, 0, O), 0)
  assert.equal(crossfadeWeight(O - 1, 0, O), 1)
  assert.deepEqual(binRanges(10, 3), [[0, 3], [3, 7], [7, 10]])
})

test('blocks stitch with no seam: an identity solve gives the input back', async () => {
  const r = rng(9)
  const x = Float32Array.from({ length: 9 * SR }, () => r())
  const out = await dereverbChannels([x], SR, {
    strength: 'light', parallel: 3, blockS: 2, overlapS: 0.6,
    runJob: async (job) => job.op === 'bins'
      ? stftBins(job.x, job.cfg, job.f0, job.f1)
      : istftBins(job.re, job.im, job.frames, job.length, job.cfg),
  })
  let err = 0
  for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(out[0][i] - x[i]))
  assert.ok(err < 1e-5, `stitch error ${err}`)
})

test('blocked and parallel WPE matches one solve within the block statistics', async () => {
  const { wet, on } = roomScene(4)
  const out = await dereverbChannels([wet], SR, {
    strength: 'light', parallel: 4, skip: 0,
    runJob: async (job) => job.op === 'bins'
      ? wpeBins(job.x, job.cfg, job.f0, job.f1)
      : istftBins(job.re, job.im, job.frames, job.length, job.cfg),
  })
  const whole = wpeChannel(wet, WPE_STRENGTHS.light)
  let e = 0, s = 0
  for (let i = 0; i < wet.length; i++) { e += (out[0][i] - whole[i]) ** 2; s += whole[i] ** 2 }
  assert.ok(db(e / s) < -100, `one block, split bins: ${db(e / s).toFixed(1)} dB from one solve`)
  // Two blocks: each solves its own statistics, so the result moves a little,
  // but the tail still comes down.
  const two = await dereverbChannels([wet], SR, {
    strength: 'light', parallel: 2, blockS: 2.5, overlapS: 1,
    runJob: async (job) => job.op === 'bins'
      ? wpeBins(job.x, job.cfg, job.f0, job.f1)
      : istftBins(job.re, job.im, job.frames, job.length, job.cfg),
  })
  const gapCut = db(energy(wet, on, 0)) - db(energy(two[0], on, 0))
  assert.ok(gapCut > 0.7, `two blocks: tail only ${gapCut.toFixed(2)} dB down`)
})

test('skip drops the leading context, and Mix blends dry and wet', async () => {
  const r = rng(11)
  const x = Float32Array.from({ length: 2 * SR }, () => r())
  const out = await dereverbChannels([x], SR, {
    strength: 'light', skip: 1000,
    runJob: async (job) => job.op === 'bins'
      ? stftBins(job.x, job.cfg, job.f0, job.f1)
      : istftBins(job.re, job.im, job.frames, job.length, job.cfg),
  })
  assert.equal(out[0].length, x.length - 1000)
  assert.ok(Math.abs(out[0][0] - x[1000]) < 1e-5)
  const dry = [new Float32Array([1, 1])]
  const wet = [new Float32Array([0, 0.5])]
  assert.deepEqual([...blendDereverb(dry, wet, 0.25)[0]], [0.75, 0.875])
  assert.equal(blendDereverb(dry, wet, 1), wet)
})

test('a long selection keeps at most BLOCKS_IN_FLIGHT blocks open, and progress runs to 1 in order', async () => {
  const r = rng(13)
  const x = Float32Array.from({ length: 12 * SR }, () => r())
  const open = new Set()
  let most = 0
  const progress = []
  const tick = () => new Promise((res) => setTimeout(res, 0))
  const out = await dereverbChannels([x], SR, {
    strength: 'light', parallel: 3, blockS: 1.5, overlapS: 0.3,
    onProgress: (f) => progress.push(f),
    runJob: async (job, onBins) => {
      if (job.op === 'bins') {
        open.add(job.x.length + ':' + job.x[0])
        most = Math.max(most, open.size)
        const res = stftBins(job.x, job.cfg, job.f0, job.f1)
        onBins?.(Math.floor((job.f1 - job.f0) / 2), res.frames)
        await tick()
        return res
      }
      await tick()
      const y = istftBins(job.re, job.im, job.frames, job.length, job.cfg)
      for (const k of open) if (+k.split(':')[0] === job.length) { open.delete(k); break }
      return y
    },
  })
  assert.ok(most <= 2, `${most} blocks open at once`)
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i] >= progress[i - 1], 'progress went backwards')
  assert.ok(Math.abs(progress.at(-1) - 1) < 1e-9, `progress ended at ${progress.at(-1)}`)
  let err = 0
  for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(out[0][i] - x[i]))
  assert.ok(err < 1e-5, `stitch error ${err}`)
})
