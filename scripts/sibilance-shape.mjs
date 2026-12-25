#!/usr/bin/env node
/**
 * Sibilance SHAPE FIDELITY: how much a processor changes the shape and tone of
 * each "s", not just how much it turns it down.
 *
 *   node scripts/sibilance-shape.mjs [--target 4] [--clip <path>]… [--json out.json]
 *
 * The question it answers (December 2026): the De-Esser's artifacts — the
 * wide band chattering, the split band darkening while it cuts, and "s" sounds
 * that come out flatter after a compressor — are all the GAIN MOVING INSIDE THE
 * "s". A gain that is constant across an event leaves a scaled copy of the
 * same "s"; anything else reshapes it. So each event is scored on the gain the
 * processor applied to it over time, read off the output against the input:
 *
 *   d(t) = env_out(t) − env_in(t), dB, the "s" band (> 3 kHz), 1 ms hop
 *
 * and, per event (frames within 30 dB of the event's own peak):
 *
 *   cut      energy reduction of the event's "s" band (dB, negative = quieter)
 *   wobble   std of d(t): every within-event gain movement. 0 = clip gain
 *   chatter  rms of d(t) minus its 10 ms average: the fast part of wobble
 *   ratio    1 / (1 + slope of d against env_in): the "s" envelope's own
 *            compression ratio. 1 = shape kept, 2 = a 2:1 compressor on the "s",
 *            < 1 = expanded. The "flatter" the owner hears
 *   edges    mean d over the first and last 20 % of the event minus over the
 *            middle 60 %: > 0 = onsets / tails lifted against the body
 *   tilt     mean change of the event's top balance, dB(4.5–12 kHz) −
 *            dB(2–4.5 kHz), out − in: < 0 = duller "s" (a static recolour)
 *   tiltVar  std of that change over the event: the tone MOVING while it cuts
 *            (the split-band darkening)
 *   prom     change in the event's level against the voice around it
 *            (full band, dB): > 0 = the "s" sticks out more than it did
 *
 * Reported as medians over the events of each clip, then pooled. De-essers are
 * compared at a MATCHED median cut (`--target`, default 4 dB), found by
 * bisection on each one's amount, since a processor that does nothing scores
 * perfectly on every shape metric. Two sanity rows lead: the identity, and a
 * static −6 dB gain (everything 0 / ratio 1 but the cut).
 *
 * EVENTS are found on the dry clip by this script's own detector, not the
 * server's Silero / F0 one: 5 ms frames whose energy is mostly above 4 kHz
 * (ratio > 0.5) and within 35 dB of the clip's loudest such frame, runs of
 * ≥ 25 ms with gaps < 10 ms merged. It finds "s", "sh", "z", most "ch" / "t"
 * releases and some breaths; it is a measuring device, applied the same way
 * to every processor.
 *
 * CLIPS default to the dry ("-off") takes the marketing players ship — MP3,
 * decoded through ffmpeg; the encoding is shared by the dry and every render,
 * so it cancels. Several are TTS with sibilance lifted by `sib-boost.mjs`;
 * pass `--clip` for real recordings.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { SR } from './marketing-renderers/shared.mjs'
import renderDeEsser from './marketing-renderers/de-esser.mjs'
import renderFET from './marketing-renderers/fet-punch.mjs'
import renderVox from './marketing-renderers/vox-pressor.mjs'
import { splitAmount, EVENT_AMOUNT_THRESHOLD_DROP_DB, EVENT_AMOUNT_DROP_SHAPE } from '../src/audio/deEsserParams.js'
import { decideClipGains } from '../src/audio/dsp/clipGainDecision.js'
import { buildClipGainEnvelope } from '../src/audio/dsp/clipGainEnvelope.js'
import { renderEventDeEsserAligned } from '../src/audio/dsp/eventDeEsser.js'
import { ALIGN_TARGET_DBFS, inputAlignDbFor } from '../src/audio/dsp/inputAlign.js'

const ROOT = resolve(import.meta.dirname, '..')

// ---- args -----------------------------------------------------------------

const args = process.argv.slice(2)
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def }
const TARGET_CUT_DB = -Math.abs(Number(opt('--target', 4)))
const JSON_OUT = opt('--json', null)
const ONLY = opt('--only', null) // comma list of processor ids
// --amount-sweep 20,40,60,80,100: the De-Esser's Amount knob in DYNAMIC vs EVENT (December 2026).
const SWEEP = opt('--amount-sweep', null)?.split(',').map(Number) ?? null
const sweepRows = []
const FIT = args.includes('--fit-event') ? {
  amounts: [20, 40, 60, 80, 100],
  gains: (opt('--gains', '1,1.5,2,3')).split(',').map(Number),
  drops: (opt('--drops', '0,3,6,9,12')).split(',').map(Number),
  shape: Number(opt('--drop-shape', 1)), // threshold drop = drop · (Amount/100)^shape
} : null
const fitRows = []
const WRITE_DIR = opt('--write', null) // write each render as <clip>.<processor>.mp3 to listen to
const clipArgs = args.flatMap((a, i) => (a === '--clip' ? [args[i + 1]] : []))

const DEFAULT_CLIPS = [
  'public/effects/de-esser/audio/narration-off.mp3',
  'public/effects/de-esser/audio/male-off.mp3',
  'public/effects/la-classic-76/audio/narration-off.mp3',
  'public/effects/la-classic-76/audio/podcast-off.mp3',
  'public/effects/voxpressor/audio/audiobook-off.mp3',
  'public/effects/voxpressor/audio/audiobook-male-off.mp3',
  'public/effects/voxpressor/audio/podcast-female-off.mp3',
]
const clips = (clipArgs.length ? clipArgs : DEFAULT_CLIPS).map(p => resolve(ROOT, p)).filter((p) => {
  if (!existsSync(p)) { console.warn(`skip (missing): ${p}`); return false }
  return true
})

// ---- audio ----------------------------------------------------------------

function decodeMono(path) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-'],
    { maxBuffer: 1 << 30 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4).slice()
}

function writeMp3(x, path) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', '-', '-b:a', '192k', path],
    { input: Buffer.from(x.buffer, x.byteOffset, x.byteLength) })
}

/** RBJ biquad, applied in place on a copy. */
function biquad(x, type, f0, q = Math.SQRT1_2) {
  const w = 2 * Math.PI * f0 / SR, cw = Math.cos(w), al = Math.sin(w) / (2 * q)
  let b0, b1, b2
  if (type === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2 } else { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2 }
  const a0 = 1 + al, a1 = -2 * cw, a2 = 1 - al
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0
  const y = new Float32Array(x.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < x.length; i++) {
    const v = B0 * x[i] + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v
  }
  return y
}
// 4th-order Butterworth sections.
const hp4 = (x, f) => biquad(biquad(x, 'hp', f, 0.5412), 'hp', f, 1.3066)
const lp4 = (x, f) => biquad(biquad(x, 'lp', f, 0.5412), 'lp', f, 1.3066)

const HOP = Math.round(SR * 0.001)

/** Mean-square per 1 ms hop over a centred `winMs` window. */
function frameEnergy(x, winMs) {
  const n = Math.floor(x.length / HOP), half = Math.round(SR * winMs / 2000)
  const cum = new Float64Array(x.length + 1)
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i]
  const e = new Float64Array(n)
  for (let f = 0; f < n; f++) {
    const c = f * HOP + (HOP >> 1), a = Math.max(0, c - half), b = Math.min(x.length, c + half)
    e[f] = (cum[b] - cum[a]) / Math.max(1, b - a)
  }
  return e
}
const db = e => 10 * Math.log10(e + 1e-20)

/** The per-frame views every metric reads, for one signal. */
function analyse(x) {
  return {
    full: frameEnergy(x, 5),
    s: frameEnergy(hp4(x, 3000), 3), // the "s" band
    det: frameEnergy(hp4(x, 4000), 5),
    lo: frameEnergy(lp4(hp4(x, 2000), 4500), 3),
    hi: frameEnergy(lp4(hp4(x, 4500), 12000), 3),
  }
}

// ---- events ---------------------------------------------------------------

function detectEvents(A) {
  const n = A.full.length
  let maxDet = 0
  for (let f = 0; f < n; f++) if (A.det[f] / (A.full[f] + 1e-20) > 0.5) maxDet = Math.max(maxDet, A.det[f])
  const floor = maxDet * 10 ** (-35 / 10)
  const on = new Uint8Array(n)
  for (let f = 0; f < n; f++) on[f] = A.det[f] > floor && A.det[f] / (A.full[f] + 1e-20) > 0.5 ? 1 : 0
  const runs = []
  for (let f = 0; f < n;) {
    if (!on[f]) { f++; continue }
    let g = f
    while (g < n && on[g]) g++
    runs.push([f, g])
    f = g
  }
  const merged = []
  for (const r of runs) {
    const last = merged[merged.length - 1]
    if (last && r[0] - last[1] < 10) last[1] = r[1]
    else merged.push([...r])
  }
  const sib = new Uint8Array(n)
  const events = merged.filter(([a, b]) => b - a >= 25)
  for (const [a, b] of events) for (let f = Math.max(0, a - 10); f < Math.min(n, b + 10); f++) sib[f] = 1
  return { events, sib }
}

/** Full-band energy (mean square) of the non-sibilant voice within ±300 ms. */
function contextEnergy(A, sib, a, b, voiceFloor) {
  let sum = 0, cnt = 0
  for (let f = Math.max(0, a - 300); f < Math.min(A.full.length, b + 300); f++) {
    if (f >= a && f < b) continue
    if (sib[f] || A.full[f] < voiceFloor) continue
    sum += A.full[f]; cnt++
  }
  return cnt >= 20 ? sum / cnt : null
}

// ---- metrics ----------------------------------------------------------------

const median = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN }
const mean = v => v.reduce((a, b) => a + b, 0) / v.length
const std = (v) => { const m = mean(v); return Math.sqrt(mean(v.map(x => (x - m) ** 2))) }

function eventMetrics(Ain, Aout, ev, ctxIn, ctxOut, sibAt) {
  const [a, b] = ev
  let pk = 0
  for (let f = a; f < b; f++) pk = Math.max(pk, Ain.s[f])
  const gate = pk * 1e-3 // within 30 dB of the event's peak
  const frames = []
  for (let f = a; f < b; f++) if (Ain.s[f] > gate) frames.push(f)
  if (frames.length < 8) return null

  const d = frames.map(f => db(Aout.s[f]) - db(Ain.s[f]))
  const ein = frames.map(f => db(Ain.s[f]))
  // energy cut
  let si = 0, so = 0
  for (let f = a; f < b; f++) { si += Ain.s[f]; so += Aout.s[f] }
  const cut = db(so) - db(si)
  // chatter: d minus its 10 ms moving average
  const smooth = d.map((_, i) => { let s = 0, c = 0; for (let j = Math.max(0, i - 5); j <= Math.min(d.length - 1, i + 5); j++) { s += d[j]; c++ } return s / c })
  const chatter = Math.sqrt(mean(d.map((v, i) => (v - smooth[i]) ** 2)))
  // envelope ratio: regression of d on env_in
  const me = mean(ein), md = mean(d)
  let cov = 0, vx = 0
  for (let i = 0; i < d.length; i++) { cov += (ein[i] - me) * (d[i] - md); vx += (ein[i] - me) ** 2 }
  const slope = vx > 1e-9 ? cov / vx : 0
  const ratio = 1 / Math.max(1e-3, 1 + slope)
  // edges vs body
  const len = b - a, e1 = a + len * 0.2, e2 = b - len * 0.2
  const edge = [], body = []
  frames.forEach((f, i) => ((f < e1 || f >= e2) ? edge : body).push(d[i]))
  const edges = edge.length && body.length ? mean(edge) - mean(body) : NaN
  // tone
  const t = frames.map(f => (db(Aout.hi[f]) - db(Aout.lo[f])) - (db(Ain.hi[f]) - db(Ain.lo[f])))
  // prominence against the voice around it
  let fi = 0, fo = 0
  for (let f = a; f < b; f++) { fi += Ain.full[f]; fo += Aout.full[f] }
  const prom = ctxIn && ctxOut ? (db(fo / len) - db(ctxOut)) - (db(fi / len) - db(ctxIn)) : NaN
  // spill: full-band gain on the 30 ms either side of the event, frames of no
  // other event — what fades and releases do to the vowel next door
  const side = (f0, f1) => {
    let si = 0, so = 0, k = 0
    for (let f = Math.max(0, f0); f < Math.min(Ain.full.length, f1); f++) {
      if (sibAt && sibAt[f] && (f < a - 10 || f >= b + 10)) continue
      si += Ain.full[f]; so += Aout.full[f]; k++
    }
    return k >= 10 && si > 0 ? db(so) - db(si) : NaN
  }
  const spillPre = side(a - 30, a), spillPost = side(b, b + 30)
  return { cut, wobble: std(d), chatter, ratio, edges, tilt: mean(t), tiltVar: std(t), prom, spillPre, spillPost }
}

const KEYS = ['cut', 'wobble', 'chatter', 'ratio', 'edges', 'tilt', 'tiltVar', 'prom', 'spillPre', 'spillPost']

function score(clip, y) {
  const Aout = analyse(y)
  const rows = []
  for (const ev of clip.events) {
    const ctxOut = contextEnergy(Aout, clip.sib, ev[0], ev[1], clip.voiceFloorOut(Aout))
    const ctxIn = clip.ctx.get(ev)
    const m = eventMetrics(clip.A, Aout, ev, ctxIn, ctxOut, clip.sibOnly)
    if (m) rows.push(m)
  }
  return rows
}
const summarise = rows => Object.fromEntries(KEYS.map(k => [k, median(rows.map(r => r[k]))]))

// ---- processors ---------------------------------------------------------------

/** The event de-esser's kernel alone (src/audio/dsp/eventDeEsser.js), threshold 0, its ratio tuned. */
const eventDeEss = (extra = {}) => (clip, ratio) => renderEventDeEsserAligned([clip.x], SR, {
  voiceLevelDb: ALIGN_TARGET_DBFS - inputAlignDbFor([clip.x], SR), ratio, thresholdDb: 0, ...extra,
}).channelData[0]

// CLASSIC (DYNAMIC) explicitly: the renderer takes the panel defaults, and
// NATURAL (EVENT) ships, so a bare Duck / EQ pair would render EVENT at its
// own Amount and ignore them.
const DYN = { mode: 'dynamic' }
const deEss = (total, split) => (x) => renderDeEsser([x], { ...DYN, ...splitAmount(total, split) }).channels[0]

/** Constant gain per event (the Sibilance Editor's decision + envelope), events from this detector. */
function clipGain(clip, ratio, padMs = 0) {
  const pad = Math.round(SR * padMs / 1000)
  const events = clip.events.map((ev) => {
    const s = Math.max(0, ev[0] * HOP - pad), e = Math.min(clip.x.length - 1, ev[1] * HOP + pad)
    let p = 0
    for (let i = s; i < e; i++) p = Math.max(p, Math.abs(clip.x[i]))
    const c = clip.ctx.get(ev)
    return { startSample: s, endSample: e, eventType: 'fricative', sibilantClass: 'strident',
      eventPeakDb: 20 * Math.log10(p + 1e-12), contextRmsDb: c ? db(c) : -60 }
  })
  const decided = decideClipGains(events, { stridentCeilingDb: 0, nonStridentCeilingDb: 0, reductionRatio: ratio, maxReductionDb: 24 })
  const { multiplier } = buildClipGainEnvelope(clip.x.length, SR, decided)
  return clip.x.map((v, i) => v * multiplier[i])
}

const FET_NARRATION = { inputDrive: 46, attack: 5, release: 3, ratio: '4', mix: 1 }
const FET_HARD = { inputDrive: 75, attack: 3, release: 6, ratio: '8', mix: 1 }

/**
 * Each processor: `make(clip, amount)` → output, with `amount` in [lo, hi]
 * bisected to the target cut when `tune` is set; fixed processors ignore it.
 */
const PROCESSORS = [
  { id: 'identity', label: 'identity (sanity)', make: clip => clip.x },
  { id: 'static', label: 'static −6 dB (sanity)', make: clip => clip.x.map(v => v * 0.5012) },
  { id: 'wide', label: 'De-Esser WIDE (split 0)', tune: [0, 100], make: (clip, a) => deEss(a, 0)(clip.x) },
  { id: 'default', label: 'De-Esser default split 33', tune: [0, 100], make: (clip, a) => deEss(a, 33)(clip.x) },
  { id: 'split', label: 'De-Esser SPLIT (split 100)', tune: [0, 100], make: (clip, a) => deEss(a, 100)(clip.x) },
  { id: 'clipgain', label: 'Clip gain, one gain per event', tune: [0, 1], make: (clip, r) => clipGain(clip, r) },
  // The Sibilance Editor's fades sit INSIDE the event, so its first and last
  // few ms ramp; padded, the whole detected event gets the flat body.
  { id: 'clipgainPad', label: 'Clip gain, fades outside the event (8 ms)', tune: [0, 1], make: (clip, r) => clipGain(clip, r, 8) },
  { id: 'event', label: 'Event kernel WIDE', tune: [0, 1], make: eventDeEss() },
  { id: 'eventSplit', label: 'Event kernel SPLIT 2.5 kHz', tune: [0, 1], make: eventDeEss({ split: 1 }) },
  { id: 'fetEvent', label: 'LA Classic 76 hard → Event de-esser WIDE 0.5', make: clip => eventDeEss()({ x: renderFET([clip.x], FET_HARD).channels[0] }, 0.5) },
  { id: 'fet', label: 'LA Classic 76 narration (4:1)', make: clip => renderFET([clip.x], FET_NARRATION).channels[0] },
  { id: 'fetHard', label: 'LA Classic 76 hard (8:1, In 75)', make: clip => renderFET([clip.x], FET_HARD).channels[0] },
  { id: 'fetWide', label: 'LA Classic 76 hard → De-Esser default 60', make: clip => deEss(60, 33)(renderFET([clip.x], FET_HARD).channels[0]) },
  { id: 'vox', label: 'VoxPressor defaults', make: clip => renderVox([clip.x], {}).channels[0] },
]

/** Bisect `amount` so the median event cut reaches TARGET_CUT_DB (cut falls with amount). */
function tuneTo(clip, proc) {
  let [lo, hi] = proc.tune
  const at = (a) => { const y = proc.make(clip, a); return { a, y, cut: median(score(clip, y).map(r => r.cut)) } }
  let top = at(hi)
  if (top.cut > TARGET_CUT_DB) return { ...top, short: true } // cannot reach the target
  let best = top
  for (let i = 0; i < 9; i++) {
    const mid = at((lo + hi) / 2)
    if (Math.abs(mid.cut - TARGET_CUT_DB) < Math.abs(best.cut - TARGET_CUT_DB)) best = mid
    if (mid.cut > TARGET_CUT_DB) lo = mid.a; else hi = mid.a
    if (Math.abs(mid.cut - TARGET_CUT_DB) < 0.1) break
  }
  return best
}

// ---- run ----------------------------------------------------------------------

const procs = ONLY ? PROCESSORS.filter(p => ONLY.split(',').includes(p.id)) : PROCESSORS
const pooled = Object.fromEntries(procs.map(p => [p.id, []]))
const perClip = []

for (const path of clips) {
  const x = decodeMono(path)
  const A = analyse(x)
  const { events, sib } = detectEvents(A)
  // voice floor: 30 dB under the clip's loud frames (95th percentile of full-band energy)
  const floorOf = (An) => { const s = [...An.full].sort((p, q) => p - q); return s[Math.floor(s.length * 0.95)] * 1e-3 }
  const ctx = new Map(events.map(ev => [ev, contextEnergy(A, sib, ev[0], ev[1], floorOf(A))]))
  const clip = { name: basename(path), x, A, events, sib, sibOnly: sib, ctx, voiceFloorOut: floorOf }
  const dur = (x.length / SR).toFixed(1)
  console.log(`\n${path.replace(ROOT + '/', '')}  ${dur} s, ${events.length} events`)

  if (FIT) {
    // EVENT laws: ratio = min(1, gain·Amount/100), threshold = 6 − drop·Amount/100,
    // against DYNAMIC at the same Amount (split 33), median per-"s" cut.
    const cutOf = y => median(score(clip, y).map(m => m.cut))
    const quiet = { air: 0, comp: false }
    for (const amt of FIT.amounts) {
      const dyn = cutOf(renderDeEsser([x], { ...quiet, ...DYN, ...splitAmount(amt, 33) }).channels[0])
      for (const gain of FIT.gains) for (const drop of FIT.drops) {
        // eventKernelParams already lowers the threshold by the INSTALLED law
        // at this ratio; add it back so the law under test is the whole drop.
        const r = Math.min(1, gain * amt / 100)
        const installed = EVENT_AMOUNT_THRESHOLD_DROP_DB * r ** EVENT_AMOUNT_DROP_SHAPE
        const ev = cutOf(renderDeEsser([x], { ...quiet, mode: 'event', eventAmount: 100 * r, eventThreshold: 6 - drop * (amt / 100) ** FIT.shape + installed }).channels[0])
        fitRows.push({ clip: clip.name, amt, gain, drop, dyn, ev })
      }
    }
    continue
  }
  if (SWEEP) {
    // The panel's Amount knob in both modes, the rest at the panel's defaults
    // (Air off, so only the cut is read): median per-"s" cut (dB) and the
    // share of "s" events cut by more than 1 dB.
    const row = (y) => { const r = score(clip, y).map(m => m.cut); return { cut: median(r), hit: r.filter(c => c < -1).length / Math.max(1, r.length) } }
    const quiet = { air: 0, comp: false }
    for (const amt of SWEEP) {
      const dyn = row(renderDeEsser([x], { ...quiet, ...DYN, ...splitAmount(amt, 33) }).channels[0])
      const ev = row(renderDeEsser([x], { ...quiet, mode: 'event', eventAmount: amt }).channels[0])
      sweepRows.push({ clip: clip.name, amt, dyn, ev })
      const f = (o) => `${o.cut.toFixed(1).padStart(6)} dB (${Math.round(o.hit * 100)}% cut)`
      console.log(`  Amount ${String(amt).padStart(3)}   DYNAMIC ${f(dyn)}   EVENT ${f(ev)}`)
    }
    continue
  }
  const entry = { clip: clip.name, events: events.length, results: {} }
  for (const p of procs) {
    const t0 = performance.now()
    let y, note = '', short = false
    if (p.tune) {
      const r = tuneTo(clip, p)
      y = r.y
      short = !!r.short
      note = `amount ${r.a.toFixed(p.tune[1] > 1 ? 1 : 3)}${r.short ? ' (max, short of target)' : ''}`
    } else y = p.make(clip)
    if (WRITE_DIR) writeMp3(y, resolve(WRITE_DIR, `${clip.name.replace(/\.[^.]+$/, '')}.${p.id}.mp3`))
    const rows = score(clip, y)
    // A tuned processor that cannot reach the target cut on this clip mostly
    // leaves its events alone and would pull the pooled medians toward "no
    // artifacts": pooled only where it got there.
    if (!short) pooled[p.id].push(...rows)
    const s = summarise(rows)
    entry.results[p.id] = { ...s, note, short }
    console.log(`  ${p.label.padEnd(42)} ${fmt(s)}  ${note}  [${((performance.now() - t0) / 1000).toFixed(1)} s]`)
  }
  perClip.push(entry)
}

if (FIT) {
  // Clips DYNAMIC really cuts (median under −1 dB at Amount 60) only.
  const live = new Set(fitRows.filter(r => r.amt === 60 && r.dyn < -1).map(r => r.clip))
  const laws = new Map()
  for (const r of fitRows.filter(r => live.has(r.clip))) {
    const k = `${r.gain}/${r.drop}`
    if (!laws.has(k)) laws.set(k, { gain: r.gain, drop: r.drop, err: [], rows: [] })
    laws.get(k).err.push((r.ev - r.dyn) ** 2); laws.get(k).rows.push(r)
  }
  const ranked = [...laws.values()].map(l => ({ ...l, rms: Math.sqrt(mean(l.err)) })).sort((a, b) => a.rms - b.rms)
  console.log(`\nEVENT law vs DYNAMIC, rms of median-cut error over ${[...live].join(', ')}:`)
  for (const l of ranked.slice(0, 6)) {
    console.log(`  gain ${l.gain} drop ${l.drop}: ${l.rms.toFixed(2)} dB`)
    for (const r of l.rows) console.log(`      ${r.clip.padEnd(28)} Amount ${String(r.amt).padStart(3)}  DYN ${r.dyn.toFixed(1)}  EVENT ${r.ev.toFixed(1)}`)
  }
}

function fmt(s) {
  const f = (v, d = 2, w = 6) => (Number.isFinite(v) ? v.toFixed(d) : '—').padStart(w)
  return `cut ${f(s.cut, 1)} wob ${f(s.wobble)} chat ${f(s.chatter)} ratio ${f(s.ratio)} edges ${f(s.edges)} tilt ${f(s.tilt)} tiltVar ${f(s.tiltVar)} prom ${f(s.prom)} spill ${f(s.spillPre)}/${f(s.spillPost, 2, 5)}`
}

console.log(`\nPOOLED (median over every event, ${clips.length} clips; de-essers matched to a ${TARGET_CUT_DB} dB median cut, pooled only on clips where they reached it)`)
const pooledSummary = {}
for (const p of procs) {
  pooledSummary[p.id] = summarise(pooled[p.id])
  console.log(`  ${p.label.padEnd(42)} ${fmt(pooledSummary[p.id])}  n=${pooled[p.id].length}`)
}

if (JSON_OUT) {
  writeFileSync(JSON_OUT, JSON.stringify({ targetCutDb: TARGET_CUT_DB, perClip, pooled: pooledSummary }, null, 2))
  console.log(`\nwrote ${JSON_OUT}`)
}
