/**
 * Event De-Esser — PROTOTYPE (December 2026). One gain per "s", decided with
 * lookahead, so the "s" comes out as a quieter copy of itself.
 *
 * WHY. `scripts/sibilance-shape.mjs` measured the De-Esser's artifacts as the
 * gain MOVING INSIDE THE "s": its attack and release leave the start and end
 * of each "s" ~1–1.4 dB less cut than the middle, its gain swings ~1.3 dB over
 * the event, and the split band's top moves ~0.6 dB while it cuts. A gain that
 * is constant across the event does none of that. Deciding one gain needs the
 * whole event — its peak, its length — before its first sample plays, so the
 * signal is delayed by `lookaheadMs` and the detector runs that far ahead of
 * the output. Everything is causal and streaming: this kernel is a worklet's
 * `process()` away, with constant latency the apply path would trim.
 *
 * DETECTOR (on the channel mean, linked gain): mean-square followers (τ 2.5 ms)
 * of the full band and of a 4th-order high-pass at `detectHz`. A frame is
 * sibilant when the high band holds more than `onRatio` of the energy and sits
 * no lower than `floorDb` under the voice level; an event starts after `onMs`
 * of that and ends after `offMs` of the ratio under `offRatio` (hysteresis).
 * Its START is backdated by `onMs` (the debounce) and both edges are widened
 * by `padMs` for the followers' lag.
 *
 * DECISION: the Sibilance Editor's (`clipGainDecision.js`), on the same two
 * numbers — the event's full-band PEAK against the CONTEXT, a slow (τ
 * `contextMs`) mean-square follower of the full band over voiced, non-sibilant
 * frames: excess = peak − (context + thresholdDb), cut = min(excess · ratio,
 * maxCutDb). The context starts at `voiceLevelDb` (the whole file's gated RMS,
 * measured as every plugin measures it), so the first "s" has one.
 *
 * GAIN: flat over the padded event, raised-cosine fades of `fadeMs` OUTSIDE
 * it, overlapping events taking the deeper gain. WIDE applies it to the whole
 * signal; SPLIT only above `splitHz`, through a linear-phase FIR low-pass whose
 * complement is exact (high = x − lp(x), both on the delayed signal), so with
 * no event the output is the input delayed, bit for bit.
 *
 * ⚠ AN EVENT LONGER THAN THE LOOKAHEAD cannot be decided whole: when its fade
 * must start playing, its gain is COMMITTED on the peak so far and held (the
 * shape still survives; a later, louder part is under-cut). Such events are
 * counted (`forced`). At the default 250 ms almost no "s" reaches it.
 */

export const EVENT_DEESSER_DEFAULTS = {
  lookaheadMs: 250,
  detectHz: 4000,
  onRatio: 0.5,
  offRatio: 0.35,
  onMs: 3,
  offMs: 10,
  minMs: 20,
  floorDb: -35, // high band vs voice level: quieter is not an "s"
  padMs: 3,
  fadeMs: 5,
  contextMs: 300,
  thresholdDb: 0, // event peak over the context level before any cut
  ratio: 0.5,
  maxCutDb: 12,
  mode: 'wide', // 'wide' | 'split'
  splitHz: 2500,
  voiceLevelDb: -20, // dBFS, the whole file's gated RMS
}

const SPLIT_TAPS = 255

function hp2(f0, sr, q) {
  const w = 2 * Math.PI * f0 / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al
  return { b0: (1 + cw) / 2 / a0, b1: -(1 + cw) / a0, b2: (1 + cw) / 2 / a0, a1: -2 * cw / a0, a2: (1 - al) / a0, x1: 0, x2: 0, y1: 0, y2: 0 }
}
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

export class EventDeEsserKernel {
  constructor(sampleRate, numChannels, params = {}) {
    const p = { ...EVENT_DEESSER_DEFAULTS, ...params }
    this.p = p
    this.sr = sampleRate
    this.nch = numChannels
    const ms = v => Math.max(1, Math.round(v * sampleRate / 1000))
    this.D = ms(p.lookaheadMs)
    this.onN = ms(p.onMs); this.offN = ms(p.offMs); this.minN = ms(p.minMs)
    this.pad = ms(p.padMs); this.fade = ms(p.fadeMs)
    this.half = p.mode === 'split' ? (SPLIT_TAPS - 1) / 2 : 0
    if (this.D < this.half + this.pad + this.fade) this.D = this.half + this.pad + this.fade
    this.fir = p.mode === 'split' ? lowpassFir(p.splitHz, sampleRate, SPLIT_TAPS) : null
    // Ring buffer per channel holding the last D + half + 1 inputs.
    this.size = 1 << Math.ceil(Math.log2(this.D + this.half + 2))
    this.mask = this.size - 1
    this.ring = Array.from({ length: numChannels }, () => new Float32Array(this.size))
    this.n = 0 // input samples consumed

    this.hp = [hp2(p.detectHz, sampleRate, 0.5412), hp2(p.detectHz, sampleRate, 1.3066)]
    this.aFast = 1 - Math.exp(-1 / (0.0025 * sampleRate))
    this.aCtx = 1 - Math.exp(-1 / (p.contextMs / 1000 * sampleRate))
    this.eFull = 0; this.eHi = 0
    this.voiceMs = 10 ** (p.voiceLevelDb / 10)
    this.ctx = this.voiceMs
    this.floor = this.voiceMs * 10 ** (p.floorDb / 10)

    this.onRun = 0; this.offRun = 0
    this.cur = null // the event being detected: { s, e, peak, ctx, seg }
    this.segs = [] // gain segments: { a, b, g } flat over [a, b), fades outside
    this.events = []
  }

  get latencySamples() { return this.D }

  /** Detector + scheduler for input sample index n with mono value m and per-channel peak pk. */
  _detect(n, m, pk) {
    const p = this.p
    const hi = runBq(this.hp[1], runBq(this.hp[0], m))
    this.eFull += this.aFast * (m * m - this.eFull)
    this.eHi += this.aFast * (hi * hi - this.eHi)
    const r = this.eHi / (this.eFull + 1e-20)
    const sib = r > p.onRatio && this.eHi > this.floor
    const offNow = r < p.offRatio || this.eHi < this.floor

    if (!this.cur) {
      this.onRun = sib ? this.onRun + 1 : 0
      if (!sib && r < 0.3 && this.eFull > this.voiceMs * 0.01) this.ctx += this.aCtx * (this.eFull - this.ctx)
      if (this.onRun >= this.onN) {
        this.cur = { s: n - this.onN + 1, e: Infinity, peak: 0, ctx: this.ctx, seg: null, ev: null }
        this.offRun = 0
      }
    }
    if (this.cur) {
      const c = this.cur
      if (pk > c.peak) c.peak = pk
      this.offRun = offNow ? this.offRun + 1 : 0
      if (this.offRun >= this.offN) {
        c.e = n - this.offN + 1
        if (c.ev) { c.ev.end = c.e; if (c.seg) c.seg.b = c.e + this.pad }
        else if (c.e - c.s >= this.minN) this._commit(c, false)
        this.cur = null
        this.onRun = 0
      } else if (!c.ev && n - c.s >= this.D - this.pad - this.fade - 1) {
        // Its fade must start playing now: decide on the peak so far, hold.
        this._commit(c, true)
      }
    }
  }

  _commit(c, forced) {
    const p = this.p
    const peakDb = 20 * Math.log10(c.peak + 1e-12)
    const ctxDb = 10 * Math.log10(c.ctx + 1e-20)
    const excess = peakDb - (ctxDb + p.thresholdDb)
    const cutDb = excess > 0 ? Math.min(excess * p.ratio, p.maxCutDb) : 0
    const ev = { start: c.s, end: c.e, peakDb, ctxDb, gainDb: -cutDb, forced }
    this.events.push(ev)
    c.ev = ev
    if (cutDb <= 0) return
    c.seg = { a: c.s - this.pad, b: c.e === Infinity ? Infinity : c.e + this.pad, g: 10 ** (-cutDb / 20), ev }
    this.segs.push(c.seg)
  }

  /** Gain at output sample index t (an input index, D behind the detector). */
  _gainAt(t) {
    let g = 1
    const F = this.fade
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i]
      let w // 1 inside, 0 outside, raised cosine across the fades
      if (t >= s.a && t < s.b) w = 1
      else if (t >= s.a - F && t < s.a) w = 0.5 - 0.5 * Math.cos(Math.PI * (t - (s.a - F)) / F)
      else if (t >= s.b && t < s.b + F) w = 0.5 + 0.5 * Math.cos(Math.PI * (t - s.b) / F)
      else continue
      const gi = 1 - w * (1 - s.g)
      if (gi < g) g = gi
    }
    return g
  }

  /** In place over `channels` (Float32Array per channel); output is the input delayed by D. */
  process(inputs, outputs, length) {
    const { nch, ring, mask, D, half, fir } = this
    for (let i = 0; i < length; i++) {
      const n = this.n
      let m = 0, pk = 0
      for (let c = 0; c < nch; c++) {
        const v = inputs[c][i]
        ring[c][n & mask] = v
        m += v
        const a = Math.abs(v); if (a > pk) pk = a
      }
      this._detect(n, m / nch, pk)

      const t = n - D
      const g = t >= 0 ? this._gainAt(t) : 1
      for (let c = 0; c < nch; c++) {
        const x = t >= 0 ? ring[c][t & mask] : 0
        if (!fir || g === 1) { outputs[c][i] = g === 1 ? x : g * x; continue }
        // lp centred on t, reading up to t + half (D ≥ half, so already in the ring)
        let lp = 0
        for (let k = 0; k < fir.length; k++) {
          const j = t + half - k
          if (j >= 0) lp += fir[k] * ring[c][j & mask]
        }
        outputs[c][i] = lp + g * (x - lp)
      }
      this.n++
      if ((n & 1023) === 0 && this.segs.length) {
        const F = this.fade
        this.segs = this.segs.filter(s => s.b + F > t)
      }
    }
  }
}

/**
 * Offline render, latency trimmed: the output lines up with the input.
 * Returns { channelData, latencySamples, events, forced }.
 */
export function processEventDeEsserBuffer(channels, sampleRate, params = {}) {
  const n = channels[0].length
  const k = new EventDeEsserKernel(sampleRate, channels.length, params)
  const D = k.latencySamples
  const inp = channels.map((c) => { const q = new Float32Array(n + D); q.set(c); return q })
  const out = channels.map(() => new Float32Array(n + D))
  const BLOCK = 128
  for (let i = 0; i < n + D; i += BLOCK) {
    const len = Math.min(BLOCK, n + D - i)
    k.process(inp.map(c => c.subarray(i, i + len)), out.map(c => c.subarray(i, i + len)), len)
  }
  const events = k.events.filter(e => e.start < n)
  return {
    channelData: out.map(c => c.slice(D, D + n)),
    latencySamples: D,
    events,
    forced: events.filter(e => e.forced).length,
  }
}
