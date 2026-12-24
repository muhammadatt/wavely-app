/**
 * Event De-Esser — the De-Esser's EVENT mode (December 2026). One gain per
 * "s", decided with lookahead, so the "s" comes out as a quieter copy of
 * itself.
 *
 * WHY. `scripts/sibilance-shape.mjs` measured the De-Esser's DYNAMIC artifacts
 * as the gain MOVING INSIDE THE "s": its attack and release leave the start
 * and end of each "s" ~1–1.4 dB less cut than the middle, its gain swings
 * ~1.3 dB over the event, and the split band's top moves ~0.6 dB while it
 * cuts. A gain that is constant across the event does none of that. Deciding
 * one gain needs the whole event — its peak, its length — before its first
 * sample plays, so the signal is delayed by the lookahead and the detector
 * runs that far ahead of the output. Causal and streaming: the worklet
 * (`eventDeEsserProcessor.js`) runs this kernel, and the apply path trims its
 * constant latency (`eventLatencySamples`).
 *
 * DETECTOR (on the channel mean, linked gain): mean-square followers (τ 2.5 ms)
 * of the full band and of the De-Esser's Detect band (a 4th-order high-pass at
 * `detectHz`, a 4th-order low-pass at `detectHiHz` below DETECT_OPEN_HZ). A
 * frame is sibilant when that band holds more than ON_RATIO of the energy and
 * sits no lower than FLOOR_DB under the voice level; an event starts after
 * ON_MS of that and ends after OFF_MS under OFF_RATIO (hysteresis). Its start
 * is backdated by ON_MS (the debounce), both edges are widened by PAD_MS for
 * the followers' lag, and events shorter than MIN_MS are left alone.
 *
 * DECISION: the Sibilance Editor's rule (`clipGainDecision.js`) on the same two
 * numbers — the event's full-band PEAK against the CONTEXT, a slow (τ
 * CONTEXT_MS) mean-square follower of the full band over voiced, non-sibilant
 * frames: excess = peak − (context + thresholdDb), cut = min(excess · ratio,
 * MAX_CUT_DB). The context starts at `voiceLevelDb` (the whole file's gated
 * RMS, measured as the De-Esser's level offset is), so the first "s" has one.
 * LISP GUARD (`guardFloorDb`, null = off): DYNAMIC's own guard, so the Guard
 * knob means the same in both modes (owner, December 2026). A detect-only
 * DeEsserKernel (`guardTap`) runs on the same input and reports, per sample,
 * how far a cut may go — its HF detector over the held 200 Hz–3 kHz voice
 * level, less the floor, relaxed for a flat fricative. EVENT's one gain is
 * capped at the MEAN over the event of that allowance clamped at 0 — the
 * average of what DYNAMIC's per-sample cap lets through (`c.aPos / c.aCnt`).
 * The largest allowance over-cut quiet narrators (−1.9 to −2.3 dB where
 * DYNAMIC takes 0.5–1.4) and the plain mean held them to 0, since most of
 * an "s" sits under the floor; the clamped mean tracks DYNAMIC on all seven
 * clips. ⚠ It REPLACED a guard on the
 * event's full-band RMS against the context, which held every "s" of a quiet
 * narrator to 0 (they sit > 10 dB under the speech) where DYNAMIC still took
 * 1–1.5 dB — dev log "EVENT guard matched to DYNAMIC".
 *
 * GAIN: flat over the padded event, raised-cosine fades of FADE_MS OUTSIDE it,
 * overlapping events taking the deeper gain. SPLIT (0–1) is a blend, not a
 * switch: above SPLIT_HZ the "s" takes the whole gain g, below it g^(1 − split)
 * — 0 is the whole signal at g (wide), 1 the top alone. The split is a
 * linear-phase FIR low-pass whose complement is exact (high = x − lp(x), both
 * on the delayed signal), so where no event is the output is the input
 * delayed, bit for bit, at any split.
 *
 * ⚠ AN EVENT LONGER THAN THE LOOKAHEAD cannot be decided whole: when its fade
 * must start playing, its gain is COMMITTED on the peak so far and held (the
 * shape still survives; a later, louder part is under-cut). Counted as
 * `forced`. On the measured clips the longest "s" was ~240 ms.
 */

import { DeEsserKernel, DE_ESSER_TUNING } from '../deEsserProcessor.js'

export const EVENT_LOOKAHEAD_MS = 200
export const EVENT_SPLIT_HZ = 2500
export const EVENT_MAX_CUT_DB = 24
/** Detect band's top at or above this is open (the De-Esser's DETECT_HI_MAX). */
const DETECT_OPEN_HZ = 20000

const ON_RATIO = 0.5
const OFF_RATIO = 0.35
const ON_MS = 3
const OFF_MS = 10
const MIN_MS = 20
const FLOOR_DB = -35
const PAD_MS = 3
const FADE_MS = 5
const CONTEXT_MS = 300
const SPLIT_TAPS = 255

export const EVENT_KERNEL_DEFAULTS = {
  thresholdDb: 6,
  ratio: 0.5,
  split: 0,
  detectHz: 4000,
  detectHiHz: DETECT_OPEN_HZ,
  guardFloorDb: null,
  voiceLevelDb: -20,
  // The advanced Sensitivity already folded into thresholdDb. INFORMATION ONLY:
  // it never touches the audio; the S report subtracts it, so each S reads
  // against the threshold Amount sets whatever Sensitivity is (see takeS).
  sensitivityDb: 0,
}

/** Most S reports a kernel holds between two takes. */
export const S_REPORT_MAX = 32

/** The stage's constant latency, samples. */
export function eventLatencySamples(sampleRate) {
  return Math.round(EVENT_LOOKAHEAD_MS * sampleRate / 1000)
}

function bq(type, f0, sr, q) {
  const w = 2 * Math.PI * Math.min(f0, 0.45 * sr) / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al
  const hp = type === 'hp'
  const b0 = (hp ? (1 + cw) : (1 - cw)) / 2 / a0
  return { b0, b1: (hp ? -(1 + cw) : (1 - cw)) / a0, b2: b0, a1: -2 * cw / a0, a2: (1 - al) / a0, x1: 0, x2: 0, y1: 0, y2: 0 }
}
function setCoeffs(s, c) { s.b0 = c.b0; s.b1 = c.b1; s.b2 = c.b2; s.a1 = c.a1; s.a2 = c.a2 }
function runBq(s, x) {
  const y = s.b0 * x + s.b1 * s.x1 + s.b2 * s.x2 - s.a1 * s.y1 - s.a2 * s.y2
  s.x2 = s.x1; s.x1 = x; s.y2 = s.y1; s.y1 = y
  return y
}

/** Blackman-windowed sinc low-pass, unity DC, `n` odd. */
function lowpassFir(fc, sr, n) {
  const h = new Float64Array(n), m = (n - 1) / 2, wc = 2 * Math.PI * fc / sr
  let sum = 0
  for (let i = 0; i < n; i++) {
    const k = i - m
    const sinc = k === 0 ? wc / Math.PI : Math.sin(wc * k) / (Math.PI * k)
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (n - 1))
    h[i] = sinc * w; sum += h[i]
  }
  for (let i = 0; i < n; i++) h[i] /= sum
  return h
}

const BUTTER4_Q = [0.5412, 1.3066]

export class EventDeEsserKernel {
  constructor(sampleRate, numChannels = 2) {
    this.sr = sampleRate
    const ms = v => Math.max(1, Math.round(v * sampleRate / 1000))
    this.D = eventLatencySamples(sampleRate)
    this.onN = ms(ON_MS); this.offN = ms(OFF_MS); this.minN = ms(MIN_MS)
    this.pad = ms(PAD_MS); this.fade = ms(FADE_MS)
    this.half = (SPLIT_TAPS - 1) / 2
    this.fir = lowpassFir(EVENT_SPLIT_HZ, sampleRate, SPLIT_TAPS)
    this.size = 1 << Math.ceil(Math.log2(this.D + this.half + 2))
    this.mask = this.size - 1
    // Detector coefficients (templates: each channel runs its own copy, see _channels).
    this.hp = BUTTER4_Q.map(q => bq('hp', 4000, sampleRate, q))
    this.lp = BUTTER4_Q.map(q => bq('lp', 18000, sampleRate, q))
    this.lpOn = false
    this._channels(numChannels)
    this.n = 0
    this.aFast = 1 - Math.exp(-1 / (0.0025 * sampleRate))
    this.aCtx = 1 - Math.exp(-1 / (CONTEXT_MS / 1000 * sampleRate))
    this.eFull = 0; this.eHi = 0

    this.onRun = 0; this.offRun = 0
    this.cur = null // the event being detected
    this.segs = [] // gain segments: flat over [a, b), fades outside
    this.events = []

    // Meter: the deepest cut applied at the output since the last take (dB > 0),
    // the dB the lisp guard held back on the latest event, and one scope point
    // per process() call: [input peak, output peak, held dB, 0] at output time.
    this.meterCut = 0
    this.lastHeld = 0
    this.scopeIn = 0; this.scopeOut = 0; this.scopeHeld = 0
    this.meterCountdown = 0
    // S report (the panel's DETECT meter): one entry per decided "s", released
    // when its start reaches the output so it lands with the sound.
    this.sPending = []
    this.sReady = []
    // The DETECT display (see takeDet): per process() call, the loudest peak
    // the detector saw, the threshold it is compared with (context + threshold)
    // and whether it was hearing an S — queued for D samples so the display
    // moves with the audio it describes.
    this.detQ = []
    this.detLvl = -Infinity; this.detThr = 0; this.detSib = false; this.detLastThr = 0
    this._sibNow = false

    // The lisp guard: DYNAMIC's kernel, detector only (see the header).
    this.guard = new DeEsserKernel(sampleRate)
    this.guard.detectOnly = true
    this.guardTap = new Float64Array(128)
    this.guardOut = Array.from({ length: numChannels }, () => new Float32Array(128))

    this.p = { ...EVENT_KERNEL_DEFAULTS }
    this.setParams(this.p)
  }

  _channels(n) {
    this.nch = n
    this.ring = Array.from({ length: n }, () => new Float32Array(this.size))
    // The detector filters run PER CHANNEL and the energies are summed, as
    // DYNAMIC's kernel does: filtering the channels' signed mean cancelled
    // anti-phase sibilance (an S out of phase between the mics read as none).
    const copy = s => ({ b0: s.b0, b1: s.b1, b2: s.b2, a1: s.a1, a2: s.a2, x1: 0, x2: 0, y1: 0, y2: 0 })
    this.dhp = Array.from({ length: n }, () => this.hp.map(copy))
    this.dlp = Array.from({ length: n }, () => this.lp.map(copy))
  }

  get latencySamples() { return this.D }

  setParams(params = {}) {
    const p = { ...this.p, ...params }
    const detectChanged = p.detectHz !== this.p.detectHz || p.detectHiHz !== this.p.detectHiHz || !this._detSet
    this.p = p
    this.voiceMs = 10 ** (p.voiceLevelDb / 10)
    if (this.ctx === undefined || !this._ctxSeen) this.ctx = this.voiceMs
    this.floor = this.voiceMs * 10 ** (FLOOR_DB / 10)
    this.guardOn = p.guardFloorDb != null
    if (this.guardOn) {
      this.guard.setParams({
        amount: 0, duck: 0, airDb: 0, lispGuard: true, lispGuardFloorDb: p.guardFloorDb,
        detectHz: p.detectHz, detectHiHz: p.detectHiHz,
        levelOffsetDb: p.voiceLevelDb - DE_ESSER_TUNING.nominalLevelDbfs,
      }, true)
    }
    if (detectChanged) {
      this._detSet = true
      BUTTER4_Q.forEach((q, i) => setCoeffs(this.hp[i], bq('hp', p.detectHz, this.sr, q)))
      this.lpOn = p.detectHiHz < DETECT_OPEN_HZ && p.detectHiHz < 0.45 * this.sr
      if (this.lpOn) BUTTER4_Q.forEach((q, i) => setCoeffs(this.lp[i], bq('lp', p.detectHiHz, this.sr, q)))
      for (const ch of this.dhp) ch.forEach((s, i) => setCoeffs(s, this.hp[i]))
      for (const ch of this.dlp) ch.forEach((s, i) => setCoeffs(s, this.lp[i]))
    }
  }

  /** One sample: `full` / `hiE` are the channels' mean full-band / detector-band power. */
  _detect(n, full, hiE, pk, allow) {
    const p = this.p
    this.eFull += this.aFast * (full - this.eFull)
    this.eHi += this.aFast * (hiE - this.eHi)
    const r = this.eHi / (this.eFull + 1e-20)
    const sib = r > ON_RATIO && this.eHi > this.floor
    const offNow = r < OFF_RATIO || this.eHi < this.floor
    this._sibNow = sib || !!this.cur

    if (!this.cur) {
      this.onRun = sib ? this.onRun + 1 : 0
      if (!sib && r < 0.3 && this.eFull > this.voiceMs * 0.01) {
        this.ctx += this.aCtx * (this.eFull - this.ctx)
        this._ctxSeen = true
      }
      if (this.onRun >= this.onN) {
        this.cur = {
          s: n - this.onN + 1, e: Infinity, peak: 0, sum: 0, cnt: 0, aPos: 0, aCnt: 0, ctx: this.ctx, seg: null, ev: null,
          // The OFF debounce's samples, held apart: the end is backdated over
          // them, so if the event ends here they are not part of it (a louder
          // vowel straight after an S must not set that S's peak).
          tPeak: 0, tSum: 0, tCnt: 0, tAPos: 0, tACnt: 0,
        }
        this.offRun = 0
      }
    }
    if (this.cur) {
      const c = this.cur
      if (offNow) {
        if (pk > c.tPeak) c.tPeak = pk
        if (allow < 300) { if (allow > 0) c.tAPos += allow; c.tACnt++ }
        c.tSum += full; c.tCnt++
        this.offRun++
      } else {
        if (this.offRun) this._mergeTail(c)
        if (pk > c.peak) c.peak = pk
        if (allow < 300) { if (allow > 0) c.aPos += allow; c.aCnt++ }
        c.sum += full; c.cnt++
        this.offRun = 0
      }
      if (this.offRun >= this.offN) {
        c.e = n - this.offN + 1
        if (c.ev) { c.ev.end = c.e; if (c.seg) c.seg.b = c.e + this.pad }
        else if (c.e - c.s >= this.minN) this._commit(c, false)
        this.cur = null
        this.onRun = 0
      } else if (!c.ev && n - c.s >= this.D - this.pad - this.fade - 1) {
        // Its fade must start playing now: decide on what has been heard, hold.
        // A debounce under way may yet be a dip inside the S, so it counts.
        this._mergeTail(c)
        this._commit(c, true)
      }
    }
  }

  /** The debounce did not end the event: its samples belong to it after all. */
  _mergeTail(c) {
    if (c.tPeak > c.peak) c.peak = c.tPeak
    c.aPos += c.tAPos; c.aCnt += c.tACnt
    c.sum += c.tSum; c.cnt += c.tCnt
    c.tPeak = 0; c.tSum = 0; c.tCnt = 0; c.tAPos = 0; c.tACnt = 0
  }

  _commit(c, forced) {
    const p = this.p
    const peakDb = 20 * Math.log10(c.peak + 1e-12)
    const ctxDb = 10 * Math.log10(c.ctx + 1e-20)
    const excess = peakDb - (ctxDb + p.thresholdDb)
    let cutDb = excess > 0 ? Math.min(excess * p.ratio, EVENT_MAX_CUT_DB) : 0
    let heldDb = 0
    if (cutDb > 0 && this.guardOn) {
      const allowed = c.aCnt ? c.aPos / c.aCnt : 0
      if (cutDb > allowed) { heldDb = cutDb - allowed; cutDb = allowed }
    }
    const ev = { start: c.s, end: c.e, peakDb, ctxDb, gainDb: -cutDb, heldDb, forced }
    this.events.push(ev)
    if (this.events.length > 4096) this.events.splice(0, 2048)
    c.ev = ev
    this.lastHeld = heldDb
    // dB over the threshold Amount sets: thresholdDb holds −sensitivity.
    this.sPending.push({ at: c.s, over: excess - (p.sensitivityDb || 0), cut: cutDb, held: heldDb, lvl: peakDb - this._detRefDb() })
    if (this.sPending.length > S_REPORT_MAX) this.sPending.shift()
    if (cutDb <= 0) return
    c.seg = { a: c.s - this.pad, b: c.e === Infinity ? Infinity : c.e + this.pad, g: 10 ** (-cutDb / 20), held: heldDb }
    this.segs.push(c.seg)
  }

  /** Gain at output sample index t (an input index, D behind the detector), and the guard's hold there. */
  _gainAt(t) {
    let g = 1, held = 0
    const F = this.fade
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i]
      let w // 1 inside, 0 outside, raised cosine across the fades
      if (t >= s.a && t < s.b) w = 1
      else if (t >= s.a - F && t < s.a) w = 0.5 - 0.5 * Math.cos(Math.PI * (t - (s.a - F)) / F)
      else if (t >= s.b && t < s.b + F) w = 0.5 + 0.5 * Math.cos(Math.PI * (t - s.b) / F)
      else continue
      const gi = 1 - w * (1 - s.g)
      if (gi < g) { g = gi; held = s.held }
    }
    this._held = held
    return g
  }

  /** Run the guard's detector on this block; its per-sample allowance, dB. */
  _runGuard(inputs, length) {
    if (this.guardTap.length < length) {
      this.guardTap = new Float64Array(length)
      this.guardOut = this.guardOut.map(() => new Float32Array(length))
    }
    while (this.guardOut.length < inputs.length) this.guardOut.push(new Float32Array(this.guardTap.length))
    this.guard.guardTap = this.guardTap
    this.guard.process(inputs, this.guardOut.slice(0, inputs.length), length)
    return this.guardTap
  }

  /** Output is the input delayed by `latencySamples`, gained per event. */
  process(inputs, outputs, length) {
    if (inputs.length !== this.nch) this._channels(inputs.length)
    const { nch, ring, mask, D, half, fir } = this
    const split = Math.min(1, Math.max(0, this.p.split))
    let inPk = 0, outPk = 0, cutMax = 0, heldMax = 0
    let dPk = 0, dSibPk = 0, dSib = false
    const tap = this.guardOn ? this._runGuard(inputs, length) : null
    for (let i = 0; i < length; i++) {
      const n = this.n
      let full = 0, hiE = 0, pk = 0
      for (let c = 0; c < nch; c++) {
        const v = inputs[c][i]
        ring[c][n & mask] = v
        const hpS = this.dhp[c]
        let hi = runBq(hpS[1], runBq(hpS[0], v))
        if (this.lpOn) { const lpS = this.dlp[c]; hi = runBq(lpS[1], runBq(lpS[0], hi)) }
        full += v * v; hiE += hi * hi
        const a = Math.abs(v); if (a > pk) pk = a
      }
      this._detect(n, full / nch, hiE / nch, pk, tap ? tap[i] : 300)
      if (this._sibNow) { dSib = true; if (pk > dSibPk) dSibPk = pk }
      else if (pk > dPk) dPk = pk

      const t = n - D
      const g = t >= 0 && this.segs.length ? this._gainAt(t) : 1
      if (g < 1) {
        const cut = -20 * Math.log10(g)
        if (cut > cutMax) cutMax = cut
        if (this._held > heldMax) heldMax = this._held
      }
      const gLow = split > 0 && g < 1 ? g ** (1 - split) : g
      for (let c = 0; c < nch; c++) {
        const x = t >= 0 ? ring[c][t & mask] : 0
        let y
        if (g === 1) y = x
        else if (gLow === g) y = g * x
        else {
          // lp centred on t, reading up to t + half (D ≥ half, so already in the ring)
          let lp = 0
          for (let k = 0; k < fir.length; k++) {
            const j = t + half - k
            if (j >= 0) lp += fir[k] * ring[c][j & mask]
          }
          y = gLow * lp + g * (x - lp)
        }
        outputs[c][i] = y
        const ax = Math.abs(x); if (ax > inPk) inPk = ax
        const ay = Math.abs(y); if (ay > outPk) outPk = ay
      }
      this.n++
      if ((n & 1023) === 0 && this.segs.length) {
        const F = this.fade
        this.segs = this.segs.filter(s => s.b + F > t)
      }
    }
    if (cutMax > this.meterCut) this.meterCut = cutMax
    this.scopeIn = inPk; this.scopeOut = outPk; this.scopeHeld = heldMax
    const tOut = this.n - D
    while (this.sPending.length && this.sPending[0].at <= tOut) {
      const e = this.sPending.shift()
      this.sReady.push(e.over, e.cut, e.held, e.lvl)
      if (this.sReady.length > 4 * S_REPORT_MAX) this.sReady.splice(0, 4)
    }
    // The DETECT display, delayed to the output.
    const ref = this._detRefDb()
    this.detQ.push({
      n: this.n,
      lvl: 20 * Math.log10((dSib ? dSibPk : dPk) + 1e-12) - ref,
      thr: 10 * Math.log10(this.ctx + 1e-20) + this.p.thresholdDb - ref,
      sib: dSib,
    })
    while (this.detQ.length && this.detQ[0].n <= tOut) {
      const d = this.detQ.shift()
      this.detLastThr = d.thr
      // An S outranks a louder non-S in the same window: it is what is cut.
      if ((d.sib && !this.detSib) || (d.sib === this.detSib && d.lvl > this.detLvl)) {
        this.detLvl = d.lvl; this.detThr = d.thr; this.detSib = d.sib
      }
    }
  }

  /**
   * The axis of the DETECT display: the threshold at the file's own level as
   * Amount sets it, Sensitivity not included (thresholdDb carries −sensitivity),
   * so moving Sensitivity moves the line, not the axis.
   */
  _detRefDb() {
    return this.p.voiceLevelDb + this.p.thresholdDb + (this.p.sensitivityDb || 0)
  }

  /**
   * The DETECT display since the last call, at output time: { lvl, thr, sib }
   * — the loudest full-band peak (an S's, if one was heard), the threshold it
   * met (context + threshold, Sensitivity included), both dB re _detRefDb, and
   * whether the detector was hearing an S. NATURAL cuts an S whose peak passes
   * the line; a louder vowel is never cut.
   */
  takeDet() {
    const d = Number.isFinite(this.detLvl)
      ? { lvl: this.detLvl, thr: this.detThr, sib: this.detSib }
      : { lvl: -300, thr: this.detLastThr, sib: false }
    this.detLvl = -Infinity; this.detSib = false
    return d
  }

  /**
   * The "s" sounds that reached the output since the last call, flat
   * [over, cut, held, lvl, …] in dB (lvl: its peak on the DETECT display's axis): over = the event's peak over the threshold
   * Amount sets (Sensitivity not included), cut = what it took, held = what the
   * lisp guard held back. Null when there are none.
   */
  takeS() {
    if (!this.sReady.length) return null
    const r = this.sReady
    this.sReady = []
    return r
  }

  /** The deepest cut since the last call, dB (≥ 0). */
  takeCut() {
    const c = this.meterCut
    this.meterCut = 0
    return c
  }
}

/**
 * The raw stream, latency NOT trimmed — what a worklet node emits, and what
 * the chunk renderer expects (it trims the chain's summed latency itself).
 */
export function processEventDeEsserBuffer(channelData, sampleRate, params = {}) {
  const n = channelData[0].length
  const k = new EventDeEsserKernel(sampleRate, channelData.length)
  k.setParams(params)
  const out = channelData.map(() => new Float32Array(n))
  const BLOCK = 128
  for (let i = 0; i < n; i += BLOCK) {
    const len = Math.min(BLOCK, n - i)
    k.process(channelData.map(c => c.subarray(i, i + len)), out.map(c => c.subarray(i, i + len)), len)
  }
  return { channelData: out, latencySamples: k.latencySamples, events: k.events }
}

/**
 * Offline render with the latency trimmed: the output lines up with the input.
 * Returns { channelData, latencySamples, events, forced }.
 */
export function renderEventDeEsserAligned(channels, sampleRate, params = {}) {
  const n = channels[0].length
  const D = eventLatencySamples(sampleRate)
  const padded = channels.map((c) => { const q = new Float32Array(n + D); q.set(c); return q })
  const r = processEventDeEsserBuffer(padded, sampleRate, params)
  const events = r.events.filter(e => e.start < n)
  return {
    channelData: r.channelData.map(c => c.slice(D, D + n)),
    latencySamples: D,
    events,
    forced: events.filter(e => e.forced).length,
  }
}
