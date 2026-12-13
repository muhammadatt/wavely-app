/**
 * Mouth De-Click — worklet kernel.
 *
 * Finds the short wet clicks a mouth makes (tongue, lips, saliva: under a
 * millisecond of impulse with 2–5 ms of ringing, mostly above 3 kHz, often
 * INSIDE a vowel) and rebuilds the band above the repair split over each one.
 * Ported from the Python prototype auditioned on the owner's "The War of the
 * Worlds" narration (December 2026), detection constant for constant.
 *
 * ── Detection (on the channel mean) ─────────────────────────────────────────
 *
 *   h        4th-order Butterworth high-pass at 4 kHz
 *   env[k]   the peak of |h| over one FRAME of D samples (D = sr / 4000, a
 *            0.25 ms grid)
 *   pk[k]    the largest env over the frame and its two neighbours
 *   p[j]     the 85th percentile of env over an 18 ms window centred on j
 *   bg[k]    the mean of p 2 ms + half a window BEFORE k and AFTER k — the
 *            neighbourhood on both sides, the click's own 2 ms left out
 *   score    20·log10(pk / bg); a frame over Sensitivity's threshold (12 dB at
 *            50) whose peak is above −60 dBFS is part of a click
 *
 * ⚠ THE 85TH PERCENTILE IS WHAT SPARES THE VOICE'S OWN PULSES. A voiced
 * vowel's glottal pulses put a spike in the high band every pitch period, and
 * a plain ratio against the local level flags every one of them (the server's
 * click_remover.py marked 13,456 "clicks" in 102 s of narration and missed the
 * three real ones checked by hand). Periodic spikes fill the top 15 % of the
 * window, so the background rises with them and they score ~10 dB; a mouth
 * click stands alone and scores 19–25.
 *
 * ⚠ AND IT DOES NOT, ON A CLEAN VOICE: a bright voice (harmonics at 1/k)
 * with little breath noise between its pulses has a high band that is all
 * spike and no floor, the percentile lands on the floor, and every period
 * scored as a click at every Sensitivity (257 of 257 on a synthetic vowel).
 * So a candidate is also VETOED when it repeats: a spike within
 * `periodRatioDb` of it one period before AND one period after, at the same
 * spacing, for any period in `periodMinMs`–`periodMaxMs` (an 80–400 Hz voice)
 * — or, for the first or last pulse of a voiced run, twins one and two
 * periods away on the one side.
 * A click is one event; a glottal pulse has a twin on both sides. Checked only
 * on candidates, so it costs nothing on the rest. Not in the prototype; on the
 * owner's narration detections go 270 → 253, the ones lost all near the
 * threshold (12–15.5 dB) and none of the five clicks checked by hand — and the
 * word onset at 1.712 s, a false positive in the prototype's weakest 25, is
 * left alone. Plosive RELEASES are not periodic and are still caught.
 *
 * Above-threshold frames within GAP (6 ms) of each other form one event,
 * capped at MAX_EVENT (8 ms). Its span: back from the event's FIRST frame
 * until |h| has stayed under twice the FLOOR — the quietest 1 ms of the 12 ms
 * before the event — for 0.3 ms (at most 4 ms), and on from its sample peak
 * until |h| has stayed under three times the floor for 1.5 ms (at most 8 ms),
 * then 0.3 ms either side. ⚠ The first build searched back from the PEAK
 * against the rms 1–8 ms before it and stopped on ONE quiet sample: it stopped
 * at the click's first zero crossing, and a click in two bursts put its first
 * burst into the level it was measured against. On the owner's narration the
 * band above 5 kHz kept a median 16.6 dB over its surroundings after repair
 * (14.7 with the noise ramp below); now 10.1, against 11.8 at click-free spots.

 * ── Repair (per channel) ────────────────────────────────────────────────────
 *
 *   high = y − LP(y)    y = the input with earlier repairs applied, over the
 *                       span, its 12 ms of context each side and SPLIT_PAD_MS
 *                       more; LP a 4th-order Butterworth at the split
 *                       (Frequency) run FORWARD AND BACKWARD (zero phase, the
 *                       prototype's sosfiltfilt) on that window alone
 *   the span of `high` is replaced by its least-squares AR interpolant from
 *   12 ms of context either side (order 24), plus a posterior noise draw
 *   (dsp/arInterpolate.js — without the draw every repair was a short HF
 *   dropout). The noise is seeded from the input samples before the gap, so
 *   the same audio draws the same fill whatever sample the kernel started on,
 *   and its level ramps from the left context's to the right's.
 *   A repair only REMOVES (`_capFill`): per 0.5 ms the fill is held to the
 *   original's level and to the context's, whichever is lower.
 *
 * ⚠ THE SPLIT MUST BE ZERO-PHASE. The first port split causally, high =
 * x − LP(x), which is NOT a high-pass: the low-pass's phase lag leaves the
 * voice's fundamentals only ~10 dB down in "high", so the repair rebuilt part
 * of the vowel too — 7.5 dB more energy removed than the prototype on the
 * owner's narration (−27.8 against −35.3 dB re the signal). A causal high-pass
 * instead fails the other way: its phase lead near the split leaves the
 * click's own top end partly in place when "high" is subtracted. Filtering
 * forward and backward on a local window needs nothing the repair does not
 * already wait for, costs nothing per sample, and is exact once the window's
 * edges have settled (SPLIT_PAD_MS is ~10 time constants at a 1 kHz split).
 *
 * What is written is a CORRECTION: out = x + (repaired − high) on the span,
 * out = x everywhere else, so the plugin is BIT-TRANSPARENT where it finds no
 * click, and moving Frequency mid-play can never click — only repairs made
 * after the move use the new split.
 *
 * ── Latency ─────────────────────────────────────────────────────────────────
 *
 * A frame is decided once the background AFTER it is known (W + G − 1 frames
 * later, ~20 ms) and the periodicity veto can see two of the longest voice
 * period (25 ms + 3 frames) — so an event is finalised ~32 ms after its last
 * frame, GAP and the decision delay. Its span can start 8 ms (MAX_EVENT) + 4 ms
 * (the onset search) + the pad before that frame, so the repair runs up to
 * ~44 ms after the span's first sample; the audio runs MOUTH_CLICK_LATENCY_MS
 * (50) late, a constant, trimmed by
 * the apply path. A span the output has already passed is clamped to what is
 * still ahead (`late` counts them; the tests require none).
 *
 * ⚠ The frame grid starts where the kernel starts, so a preview and an apply
 * of the same audio can disagree on a click at the very edge of the threshold.
 *
 * This file is BOTH a normal ES module and an AudioWorklet module (registers
 * 'mouth-click-processor'); it imports from ./dsp/, so its loader goes through
 * `?worker&url` like the others.
 */

import { highpass, lowpass, butterworthQs, DENORMAL_FLOOR } from './dsp/biquad.js'
import {
  createArWorkspace, lsarInterpolate, seededNormal, hashSamples, NormalSource,
} from './dsp/arInterpolate.js'
import {
  toKernelParams, MOUTH_CLICK_DEFAULTS, MOUTH_CLICK_LATENCY_MS, CLICK_LENGTHS, NEAR_MISS_DB, thresholdDb,
} from './mouthClickParams.js'

export const MOUTH_CLICK_KERNEL_DEFAULTS = toKernelParams(MOUTH_CLICK_DEFAULTS)

/** Internal constants (the prototype's), fixed at build time. */
export const MOUTH_CLICK_TUNING = {
  detectHz: 4000,
  frameHz: 4000, // detection grid: one frame per 0.25 ms
  windowMs: 18, // background percentile window
  guardMs: 2, // the click's own neighbourhood left out of its background
  percentile: 85,
  bgFloor: 1e-5,
  peakFloor: 1e-3, // −60 dBFS
  periodMinMs: 2.5,
  periodMaxMs: 12.5,
  periodRatioDb: -6,
  gapMs: 6,
  maxEventMs: 8,
  spanPreMs: 8, // 'rms' level: 1–8 ms before its peak
  spanPreGapMs: 1,
  spanLevel: 'floor', // what a span's edges are measured against: 'floor' or 'rms' (the first build)
  spanFloorMs: 12, // 'floor': the quietest block of the 12 ms before the click's first frame
  spanFloorBlockMs: 1,
  fillCap: true, // a fill is never louder than what it replaces, nor than its context
  fillCapBlockMs: 0.5,
  fillCapCtxMs: 4,
  fillCapCtxDb: 3,
  spanBackMs: 4,
  spanForwardMs: 8, // the default only: the Length switch sets it per call (CLICK_LENGTHS)
  spanQuietMs: 1.5, // a brief dip inside a click (≤ 1.5 ms) does not end it
  spanQuietBackMs: 0.3, // the onset search stops on a run this long under the start level, not on one sample
  spanPadMs: 0.3,
  spanStartRatio: 2,
  spanEndRatio: 3,
  contextMs: 12,
  splitPadMs: 4, // settling either side of the zero-phase split's window
  order: 24,
  meterHz: 30,
}

const BUTTER4_Q = butterworthQs(4)
/** A repair whose first sample is due out within this many samples runs at once. */
const REPAIR_SLACK = 512

/** One biquad section, direct form II transposed, explicit state. */
class Biquad {
  constructor(c) {
    this.set(c)
    this.z1 = 0
    this.z2 = 0
  }

  set(c) {
    this.b0 = c.b0
    this.b1 = c.b1
    this.b2 = c.b2
    this.a1 = c.a1
    this.a2 = c.a2
  }

  tick(x) {
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b2 * x - this.a2 * y
    return y
  }

  flushDenormals() {
    if (Math.abs(this.z1) < DENORMAL_FLOOR && Math.abs(this.z2) < DENORMAL_FLOOR) {
      this.z1 = 0
      this.z2 = 0
    }
  }
}

function nextPow2(n) {
  let p = 1
  while (p < n) p <<= 1
  return p
}

export class MouthClickKernel {
  constructor(sampleRate, tuning = {}) {
    const T = { ...MOUTH_CLICK_TUNING, ...tuning }
    this.sampleRate = sampleRate
    this.T = T
    const ms = v => Math.max(1, Math.round((v / 1000) * sampleRate))

    // ── detection grid ──
    this.D = Math.max(1, Math.round(sampleRate / T.frameHz))
    const framesPerMs = sampleRate / this.D / 1000
    this.W = Math.max(4, Math.floor(T.windowMs * framesPerMs))
    this.G = Math.max(1, Math.floor(T.guardMs * framesPerMs))
    this.halfW = this.W >> 1
    this.rank = Math.min(this.W - 1, Math.floor((this.W * T.percentile) / 100))
    this.periodMin = Math.max(2, Math.round(T.periodMinMs * framesPerMs))
    this.periodMax = Math.round(T.periodMaxMs * framesPerMs)
    this.periodRatio = Math.pow(10, T.periodRatioDb / 20)
    // Frame i is decided once p[i + halfW + G] exists — once frame
    // i + halfW + G + (W − halfW − 1) is complete — and once the periodicity
    // veto can see two of the longest period ahead (a voiced run's first
    // pulse has its twins on that side only).
    this.R = Math.max(this.W + this.G - 1, 2 * this.periodMax + 3)
    this.vetoed = 0
    this.gapFrames = Math.max(1, Math.floor(T.gapMs * framesPerMs))
    this.maxEventFrames = Math.max(1, Math.floor(T.maxEventMs * framesPerMs))
    this.FR = nextPow2(this.R + this.maxEventFrames + this.W + 4 * this.G + 64) // frame rings
    this.frMask = this.FR - 1
    this.env = new Float64Array(this.FR)
    this.p = new Float64Array(this.FR)
    this.sorted = new Float64Array(this.W) // the last W env values, ascending (zeros to start)
    this.frameMax = 0
    this.frameFill = 0
    this.frame = -1 // index of the last completed frame
    // NEAR MISSES, for the scope: frames that would be caught at a higher
    // Sensitivity (within NEAR_MISS_DB under the threshold, no lower than the
    // threshold at Sensitivity 100, and not one of the voice's own pulses).
    // Kept per frame until the output passes them, so the ring spans the
    // latency plus the decision delay.
    this.nearFloorDb = thresholdDb(100)
    this.NR = nextPow2(Math.ceil(MOUTH_CLICK_LATENCY_MS / 1000 * sampleRate / this.D) + this.R + 16)
    this.nearMask = this.NR - 1
    this.near = new Uint8Array(this.NR)
    this.hp = [new Biquad(highpass(sampleRate, T.detectHz, BUTTER4_Q[0])), new Biquad(highpass(sampleRate, T.detectHz, BUTTER4_Q[1]))]

    // ── span / repair sizes ──
    this.preS = ms(T.spanPreMs)
    this.preGapS = ms(T.spanPreGapMs)
    this.floorS = ms(T.spanFloorMs)
    this.floorBlockS = ms(T.spanFloorBlockMs)
    this.capBlockS = ms(T.fillCapBlockMs)
    this.capCtxS = ms(T.fillCapCtxMs)
    this.capCtxLin = Math.pow(10, T.fillCapCtxDb / 20)
    this.backS = ms(T.spanBackMs)
    // Buffers are sized for the LONGEST reach the Length switch offers, so a
    // switch never allocates on the audio thread.
    this.maxFwdS = ms(Math.max(T.spanForwardMs, ...Object.values(CLICK_LENGTHS)))
    this.fwdS = ms(T.spanForwardMs)
    this.quietS = ms(T.spanQuietMs)
    this.quietBackS = ms(T.spanQuietBackMs)
    this.padS = ms(T.spanPadMs)
    this.ctx = Math.max(2 * T.order + 2, ms(T.contextMs))
    this.splitPad = ms(T.splitPadMs)
    this.maxGap = this.backS + this.maxFwdS + 2 * this.padS + this.maxEventFrames * this.D + 2 * this.D
    this.ws = createArWorkspace(this.maxGap, this.ctx, T.order)
    this.win = new Float64Array(this.maxGap + 2 * (this.ctx + this.splitPad)) // y over the split window
    this.lo = new Float64Array(this.win.length)
    this.buf = new Float64Array(this.maxGap + 2 * this.ctx)
    this.capGain = new Float64Array(Math.ceil(this.maxGap / this.capBlockS) + 1)
    this.split = [new Biquad(lowpass(sampleRate, 2500, BUTTER4_Q[0])), new Biquad(lowpass(sampleRate, 2500, BUTTER4_Q[1]))]

    this.latencySamples = Math.round((MOUTH_CLICK_LATENCY_MS / 1000) * sampleRate)
    this.N = nextPow2(this.latencySamples + this.ctx + this.splitPad + this.maxGap + Math.max(this.preS, this.floorS + this.backS) + 4096)
    this.mask = this.N - 1
    this.h = new Float64Array(this.N) // detection band, mono

    this.t = -1 // absolute index of the last sample written
    this.chans = []
    this.event = null // { a, b, last } in frames
    // Pending repairs, a fixed ring (no allocation on the audio thread).
    this.jobs = Array.from({ length: 64 }, () => ({ st: 0, en: 0, ready: 0 }))
    this.jobHead = 0
    this.jobCount = 0
    this.noise = new NormalSource()
    this.repairedTo = -1 // repairs never overlap: a later span starts after the last
    this.clicks = 0
    this.late = 0
    this.listen = 'off'

    this.meterPeriod = Math.round(sampleRate / T.meterHz)
    this.meterCount = 0
    this.scopeIn = 0
    this.scopeOut = 0
    this.scopeMark = 0
    this.scopeNear = 0
    this.nearMisses = 0
    this.removedPeak = 0

    this.params = { ...MOUTH_CLICK_KERNEL_DEFAULTS }
    this.thr = this.params.thresholdDb
    this.splitHz = 0
    this._setSplit(this.params.splitHz)
    this._warmUp()
  }

  /**
   * A few repairs on noise before any audio arrives, so the engine has
   * compiled the solve before the first real click: cold, the first repairs
   * cost 5–9 ms of a 2.7 ms quantum (measured in node); warm, ≤ 1 ms.
   */
  _warmUp() {
    const n = Math.min(this.maxGap, Math.round(0.004 * this.sampleRate))
    const len = n + 2 * this.ctx
    const r = seededNormal(1)
    for (let i = 0; i < len; i++) this.buf[i] = 0.01 * r()
    for (let k = 0; k < 12; k++) lsarInterpolate(this.buf, this.ctx, n, this.ctx, this.ws, this.noise.reseed(k).next)
    for (let i = 0; i < this.win.length; i++) this.win[i] = 0.01 * r()
    for (let k = 0; k < 4; k++) this._filtfilt(this.win.length)
  }

  setParams(p = {}) {
    Object.assign(this.params, p)
    this.thr = this.params.thresholdDb
    if (this.params.splitHz !== this.splitHz) this._setSplit(this.params.splitHz)
    const fwd = Number(this.params.spanForwardMs)
    if (Number.isFinite(fwd)) this.fwdS = Math.min(this.maxFwdS, Math.max(1, Math.round((fwd / 1000) * this.sampleRate)))
  }

  setListen(mode) {
    this.listen = mode === 'delta' ? 'delta' : 'off'
  }

  _setSplit(hz) {
    this.splitHz = hz
    this.split[0].set(lowpass(this.sampleRate, hz, BUTTER4_Q[0]))
    this.split[1].set(lowpass(this.sampleRate, hz, BUTTER4_Q[1]))
  }

  /** lo = the split's low-pass of win[0..n), forward then backward, from rest. */
  _filtfilt(n) {
    const { win, lo, split } = this
    for (const b of split) { b.z1 = 0; b.z2 = 0 }
    for (let i = 0; i < n; i++) lo[i] = split[1].tick(split[0].tick(win[i]))
    for (const b of split) { b.z1 = 0; b.z2 = 0 }
    for (let i = n - 1; i >= 0; i--) lo[i] = split[1].tick(split[0].tick(lo[i]))
  }

  _channel(ch) {
    while (this.chans.length <= ch) {
      this.chans.push({ x: new Float32Array(this.N), corr: new Float64Array(this.N) })
    }
    return this.chans[ch]
  }

  /** Insert env value v into the sorted window and drop `old` (the value leaving it). */
  _slide(v, old) {
    const a = this.sorted
    const n = a.length
    // remove `old`
    let i = 0
    while (i < n && a[i] !== old) i++
    if (i === n) i = n - 1 // cannot happen; keep the array full
    for (; i < n - 1; i++) a[i] = a[i + 1]
    // insert v into a[0 .. n−1)
    let j = n - 1
    while (j > 0 && a[j - 1] > v) {
      a[j] = a[j - 1]
      j--
    }
    a[j] = v
  }

  /**
   * Is the peak near frame i one of a train — a twin one period before and
   * after? Measured from the PEAK frame (the largest of i − 1 … i + 1), not
   * from i: a flank frame's pk is its neighbour's, and from the flank the two
   * twins sit at different distances (−29 / +30 frames on a 130 Hz vowel),
   * which let the flanks of every pulse through.
   */
  _periodic(i, pk) {
    let c = i
    if (this._env(i - 1) > this._env(c)) c = i - 1
    if (this._env(i + 1) > this._env(c)) c = i + 1
    const lim = pk * this.periodRatio
    const near = k => Math.max(this._env(k - 1), this._env(k), this._env(k + 1))
    for (let T = this.periodMin; T <= this.periodMax; T++) {
      const before = near(c - T) >= lim
      const after = near(c + T) >= lim
      // Both sides, or — the first or last pulse of a voiced run, with nothing
      // on its other side — two periods on one side.
      if (before && after) return true
      if (after && this._near2(c + 2 * T) >= lim) return true
      if (before && this._near2(c - 2 * T) >= lim) return true
    }
    return false
  }

  /** The largest env within two frames of k (two periods drift twice as far). */
  _near2(k) {
    return Math.max(this._env(k - 2), this._env(k - 1), this._env(k), this._env(k + 1), this._env(k + 2))
  }

  /** env of frame k; 0 before the start and for any frame not yet complete. */
  _env(k) {
    return k < 0 || k > this.frame ? 0 : this.env[k & this.frMask]
  }

  _p(k) {
    return k < 0 ? 0 : this.p[k & this.frMask]
  }

  /** One completed frame f: update the background and decide frame f − R. */
  _onFrame(f, value) {
    const m = this.frMask
    this.near[f & this.nearMask] = 0 // a new frame's slot, read long ago
    const leaving = this._env(f - this.W)
    this.env[f & m] = value
    this._slide(value, leaving)
    // The window [f − W + 1, f] is centred on j = f − W + 1 + halfW.
    const j = f - this.W + 1 + this.halfW
    if (j >= 0) this.p[j & m] = this.sorted[this.rank]

    const i = f - this.R
    if (i < 1) return
    const pk = Math.max(this._env(i - 1), this._env(i), this._env(i + 1))
    const bg = Math.max(
      0.5 * (this._p(i - this.halfW - this.G) + this._p(i + this.halfW + this.G)),
      this.T.bgFloor,
    )
    const score = pk > this.T.peakFloor ? 20 * Math.log10(pk / bg) : -Infinity
    let above = score > this.thr
    if (above && this._periodic(i, pk)) {
      above = false
      this.vetoed++
    } else if (!above && score > Math.max(this.nearFloorDb, this.thr - NEAR_MISS_DB) && !this._periodic(i, pk)) {
      this.near[i & this.nearMask] = 1
      if (!this.near[(i - 1) & this.nearMask]) this.nearMisses++
    }

    const ev = this.event
    if (ev && (i - ev.last > this.gapFrames || i - ev.a >= this.maxEventFrames)) {
      this._finalise(ev)
      this.event = null
    }
    if (above) {
      if (this.event) {
        this.event.b = i
        this.event.last = i
      } else {
        this.event = { a: i, b: i, last: i }
      }
    }
  }

  /** An event's span from the detection band, queued for repair. */
  _finalise(ev) {
    const h = this.h
    const M = this.mask
    const D = this.D
    // The sample peak within the event's frames.
    let pk = ev.a * D
    let best = -1
    for (let n = ev.a * D; n < (ev.b + 1) * D; n++) {
      const v = Math.abs(h[n & M])
      if (v > best) {
        best = v
        pk = n
      }
    }
    // The level the span's edges are measured against.
    let pre
    let from = pk // where the onset search starts
    if (this.T.spanLevel === 'floor') {
      // The quietest 1 ms block of the 12 ms before the click's first frame.
      // ⚠ NOT THE RMS JUST BEFORE THE PEAK (the first build): a click in two
      // bursts put its first burst in that window, the level came out at the
      // click's own, and the search stopped at once — 3 ms of click left in.
      from = ev.a * D
      const B = this.floorBlockS
      let best2 = Infinity
      for (let b0 = from - this.floorS; b0 + B <= from; b0 += B) {
        let e = 0
        for (let n = b0; n < b0 + B; n++) e += h[n & M] * h[n & M]
        if (e < best2) best2 = e
      }
      pre = Math.sqrt(best2 / B) + 1e-6
    } else {
      // The first build: rms of h 1–8 ms before its peak.
      let s2 = 0
      let cnt = 0
      for (let n = pk - this.preS; n < pk - this.preGapS; n++) {
        s2 += h[n & M] * h[n & M]
        cnt++
      }
      pre = Math.sqrt(cnt ? s2 / cnt : 0) + 1e-6
    }
    // Back to where the click starts: the first sample of the quiet run that
    // stops the search. ⚠ A RUN, NOT ONE SAMPLE: the click rings, and a search
    // that stopped on the first small sample stopped at its first zero crossing,
    // leaving the onset outside the repair.
    const startLevel = this.T.spanStartRatio * pre
    let st = from
    let quietBack = 0
    while (st > from - this.backS) {
      st--
      quietBack = Math.abs(h[st & M]) < startLevel ? quietBack + 1 : 0
      if (quietBack > this.quietBackS) break
    }
    st += quietBack
    let en = pk
    let quiet = 0
    const lim = pk + this.fwdS
    while (en < lim) {
      en++
      quiet = Math.abs(h[en & M]) < this.T.spanEndRatio * pre ? quiet + 1 : 0
      if (quiet > this.quietS) break
    }
    st -= this.padS
    en += this.padS
    this.clicks++
    if (this.jobCount === this.jobs.length) return // cannot happen: ≤ ~12 are ever pending
    const job = this.jobs[(this.jobHead + this.jobCount++) & (this.jobs.length - 1)]
    job.st = st
    job.en = en
    job.ready = en + this.ctx + this.splitPad
  }

  /**
   * A repair only ever REMOVES. Per block, the fill is held to the original's
   * level and to its context's (the two sides' levels next to the gap,
   * interpolated in dB across it, + fillCapCtxDb), whichever is lower; the block
   * gains are interpolated sample by sample so the cap adds no edges of its own.
   * ⚠ WITHOUT IT A LONG GAP CAME BACK LOUDER: over 15–18 ms the posterior draw
   * of a peaky averaged model climbed to −40 dB where the click's tail was −60.
   * `buf` is the original high band with `ctx` samples either side of the gap.
   */
  _capFill(out, buf, ctx, n) {
    const C = Math.min(this.capCtxS, ctx)
    let eL = 0
    let eR = 0
    for (let i = 0; i < C; i++) {
      eL += buf[ctx - 1 - i] * buf[ctx - 1 - i]
      eR += buf[ctx + n + i] * buf[ctx + n + i]
    }
    const lL = Math.log(Math.sqrt(eL / C) + 1e-9)
    const lR = Math.log(Math.sqrt(eR / C) + 1e-9)
    const B = this.capBlockS
    const nb = Math.ceil(n / B)
    const g = this.capGain
    for (let b = 0; b < nb; b++) {
      const a = b * B
      const e = Math.min(n, a + B)
      let eo = 0
      let ef = 0
      for (let j = a; j < e; j++) {
        eo += buf[ctx + j] * buf[ctx + j]
        ef += out[j] * out[j]
      }
      const len = e - a
      const u = (a + e) / 2 / n
      const ctxLvl = Math.exp(lL + (lR - lL) * u) * this.capCtxLin
      const target = Math.min(Math.sqrt(eo / len), ctxLvl)
      const have = Math.sqrt(ef / len)
      g[b] = have > target ? target / have : 1
    }
    // Interpolate between block centres (held flat beyond the first and last).
    for (let j = 0; j < n; j++) {
      const pos = (j + 0.5) / B - 0.5
      const b0 = Math.max(0, Math.min(nb - 1, Math.floor(pos)))
      const b1 = Math.min(nb - 1, b0 + 1)
      const f = Math.max(0, Math.min(1, pos - b0))
      out[j] *= g[b0] + (g[b1] - g[b0]) * f
    }
  }

  _repair(job) {
    let st = job.st
    const en = job.en
    if (st <= this.repairedTo) st = this.repairedTo + 1
    const outHead = this.t - this.latencySamples
    if (st < outHead) {
      this.late++
      st = outHead
    }
    const n = en - st
    if (n < 1) return
    const M = this.mask
    const ctx = this.ctx
    const pad = this.splitPad
    const buf = this.buf
    const win = this.win
    const lo = this.lo
    const w0 = st - ctx - pad // the split window's first sample
    const wn = n + 2 * (ctx + pad)
    for (const s of this.chans) {
      // The input with the repairs so far applied (the left context may hold
      // an earlier repair; the prototype repaired in place too), split.
      for (let i = 0; i < wn; i++) {
        const k = (w0 + i) & M
        win[i] = s.x[k] + s.corr[k]
      }
      this._filtfilt(wn)
      for (let i = 0; i < n + 2 * ctx; i++) buf[i] = win[pad + i] - lo[pad + i]
      const h0 = (st - 16) & M
      const seed = (h0 + 16 <= this.N ? hashSamples(s.x, h0, 16) : 0x5bd1e995) ^ Math.imul(n, 0x9e3779b1)
      if (!lsarInterpolate(buf, ctx, n, ctx, this.ws, this.noise.reseed(seed).next)) continue
      const out = this.ws.out
      if (this.T.fillCap) this._capFill(out, buf, ctx, n)
      for (let j = 0; j < n; j++) {
        // repaired high − original high
        s.corr[(st + j) & M] = out[j] - buf[ctx + j]
      }
    }
    this.repairedTo = en - 1
  }

  /**
   * Process n samples. `inputChannels` / `outputChannels` are Float32Array per
   * channel; the output is delayed by `latencySamples`.
   */
  process(inputChannels, outputChannels, n) {
    const nIn = inputChannels.length
    const nOut = outputChannels.length
    if (nIn === 0 || nOut === 0) return
    const chans = []
    for (let ch = 0; ch < nOut; ch++) chans.push(this._channel(ch))
    const M = this.mask
    const L = this.latencySamples
    const D = this.D
    const delta = this.listen === 'delta'
    const inv = 1 / nOut
    let scIn = 0
    let scOut = 0
    let mark = 0
    let nearQ = 0
    let removed = 0
    let repaired = false

    for (let i = 0; i < n; i++) {
      const t = ++this.t
      const k = t & M
      let mono = 0
      for (let ch = 0; ch < nOut; ch++) {
        const s = chans[ch]
        const x = inputChannels[ch < nIn ? ch : nIn - 1][i]
        s.x[k] = x
        s.corr[k] = 0
        mono += x
      }
      const hv = this.hp[1].tick(this.hp[0].tick(mono * inv))
      this.h[k] = hv
      const a = hv < 0 ? -hv : hv
      if (a > this.frameMax) this.frameMax = a
      if (++this.frameFill === D) {
        this._onFrame(++this.frame, this.frameMax)
        this.frameMax = 0
        this.frameFill = 0
      }
      // At most one repair per quantum, unless the next one's audio is due out
      // within REPAIR_SLACK samples — a burst of clicks then spreads over the
      // latency's spare few ms instead of landing on one quantum.
      while (this.jobCount) {
        const job = this.jobs[this.jobHead]
        if (job.ready > t || (repaired && job.st - (t - L) >= REPAIR_SLACK)) break
        this._repair(job)
        this.jobHead = (this.jobHead + 1) & (this.jobs.length - 1)
        this.jobCount--
        repaired = true
      }

      // Output: the sample L behind.
      const o = (t - L) & M
      if (t >= L && this.near[Math.floor((t - L) / D) & this.nearMask]) nearQ = 1
      for (let ch = 0; ch < nOut; ch++) {
        const s = chans[ch]
        const x = t - L < 0 ? 0 : s.x[o]
        const c = t - L < 0 ? 0 : s.corr[o]
        const ax = x < 0 ? -x : x
        if (ax > scIn) scIn = ax
        if (c !== 0) {
          mark = 1
          const ac = c < 0 ? -c : c
          if (ac > removed) removed = ac
        }
        const y = c === 0 ? x : x + c
        const ay = y < 0 ? -y : y
        if (ay > scOut) scOut = ay
        outputChannels[ch][i] = delta ? -c : y
      }
    }

    this.hp[0].flushDenormals()
    this.hp[1].flushDenormals()

    // The scope shades a quantum whose output sits ≥ 0.75 dB under its input.
    // A click inside a vowel barely moves the quantum's peak, so a repaired
    // quantum is reported 1 dB under: the scope says WHERE, the counter how many.
    this.scopeIn = scIn
    this.scopeOut = mark ? Math.min(scOut, scIn * 0.891) : scOut
    this.scopeMark = mark
    this.scopeNear = nearQ
    if (removed > this.removedPeak) this.removedPeak = removed
    this.meterCount += n
  }

  /** Meter readings once a meter period has passed, else null. */
  takeMeters(force = false) {
    if (!force && this.meterCount < this.meterPeriod) return null
    this.meterCount = 0
    const m = {
      clicks: this.clicks,
      removedDb: this.removedPeak > 0 ? 20 * Math.log10(this.removedPeak) : -Infinity,
    }
    this.removedPeak = 0
    return m
  }
}

/**
 * One-shot offline convenience: process a whole buffer through a fresh kernel.
 * Used by tests and scripts; the app renders through an OfflineAudioContext
 * running the worklet so preview and apply share one code path. The output is
 * delayed by the kernel's latency, like the worklet's.
 */
export function processMouthClickBuffer(channelData, sampleRate, kernelParams = {}, { listen = 'off', tuning } = {}) {
  const kernel = new MouthClickKernel(sampleRate, tuning)
  kernel.setParams(kernelParams)
  kernel.setListen(listen)
  const n = channelData[0].length
  const output = channelData.map(() => new Float32Array(n))
  const BLOCK = 128
  for (let off = 0; off < n; off += BLOCK) {
    const len = Math.min(BLOCK, n - off)
    kernel.process(
      channelData.map(c => c.subarray(off, off + len)),
      output.map(c => c.subarray(off, off + len)),
      len,
    )
  }
  return { channelData: output, latencySamples: kernel.latencySamples, kernel }
}

/**
 * Activity-scope points per meter message: the De-Esser's four floats — input
 * peak, output peak, 1 where a NEAR MISS passed (a click a higher Sensitivity
 * would catch; the De-Esser's guard slot) and 1 where a click was repaired.
 */
export const MOUTH_CLICK_SCOPE_STRIDE = 4
export const MOUTH_CLICK_SCOPE_BATCH_MAX = 64

// ── AudioWorklet registration (worklet scope only) ──────────────────────────

if (typeof registerProcessor === 'function') {
  class MouthClickWorkletProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super()
      this.kernel = new MouthClickKernel(sampleRate)
      this.scope = new Float32Array(MOUTH_CLICK_SCOPE_BATCH_MAX * MOUTH_CLICK_SCOPE_STRIDE)
      this.scopeCount = 0
      if (options?.processorOptions?.params) {
        this.kernel.setParams(options.processorOptions.params)
      }
      this.port.onmessage = (e) => {
        if (e.data?.type === 'params') this.kernel.setParams(e.data.params)
        else if (e.data?.type === 'listen') this.kernel.setListen(e.data.mode)
      }
    }

    process(inputs, outputs) {
      const input = inputs[0]
      const output = outputs[0]
      if (!output || output.length === 0) return true
      const n = output[0].length
      if (!input || input.length === 0) {
        for (const ch of output) ch.fill(0)
        return true
      }
      const k = this.kernel
      k.process(input, output, n)
      const sc = this.scope
      if (this.scopeCount < MOUTH_CLICK_SCOPE_BATCH_MAX) {
        const o = this.scopeCount * MOUTH_CLICK_SCOPE_STRIDE
        sc[o] = k.scopeIn
        sc[o + 1] = k.scopeOut
        sc[o + 2] = k.scopeNear
        sc[o + 3] = k.scopeMark
        this.scopeCount++
      } else {
        const o = (MOUTH_CLICK_SCOPE_BATCH_MAX - 1) * MOUTH_CLICK_SCOPE_STRIDE
        sc[o] = Math.max(sc[o], k.scopeIn)
        sc[o + 1] = Math.max(sc[o + 1], k.scopeOut)
        sc[o + 2] = Math.max(sc[o + 2], k.scopeNear)
        sc[o + 3] = Math.max(sc[o + 3], k.scopeMark)
      }
      const m = k.takeMeters()
      if (m) {
        this.port.postMessage({ type: 'meters', ...m, scope: sc.subarray(0, this.scopeCount * MOUTH_CLICK_SCOPE_STRIDE) })
        this.scopeCount = 0
      }
      return true
    }
  }

  registerProcessor('mouth-click-processor', MouthClickWorkletProcessor)
}
