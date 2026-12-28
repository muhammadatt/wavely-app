/**
 * The rolling playback scheduler (src/audio/playbackScheduler.js;
 * docs/disk-backed-audio-stage-2.md, step 3), on a fake clock.
 *
 * Every test rebuilds WHAT IS HEARD from the nodes the scheduler started —
 * each node's buffer laid at the context frame it was started on, cut where
 * it was stopped — and compares it with the timeline's own samples. So "no
 * sample skipped, none played twice, none late" is checked, not assumed.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { audioSegment, recalcOutputStarts, silenceSegment } from '../../src/audio/operations.js'
import {
  createPlaybackScheduler, sourceAudio, LOAD_AHEAD_SEC, SCHEDULE_HORIZON_SEC,
} from '../../src/audio/playbackScheduler.js'
import { renderRegionToBuffer } from '../../src/audio/regionRender.js'
import { BufferLostError } from '../../src/platform/bufferStore.js'
import { fakeAudioBuffer } from '../helpers/fakeOpfs.js'
import { withChunkedStore } from '../helpers/sources.js'

// A slow rate keeps the arrays small: a chunk is one second, 1,000 frames.
const RATE = 1000
const CHUNK = 1000
const GUARD = 1e-4
const f = n => n / RATE

function makeContext() {
  const started = []
  const ctx = {
    currentTime: 0,
    sampleRate: RATE,
    createBuffer: (channels, length, sampleRate) => fakeAudioBuffer(length, channels, sampleRate),
    createBufferSource() {
      const node = {
        buffer: null,
        onended: null,
        connect(dest) { node.to = dest },
        disconnect() {},
        start(at, offset, duration) {
          assert.ok(node.buffer, 'a node is started with a buffer')
          assert.ok(at >= ctx.currentTime - 0.002, `a node is never started late (at ${at}, clock ${ctx.currentTime})`)
          node.entry = { at, offset, duration, node, stopAt: Infinity, booked: ctx.currentTime }
          started.push(node.entry)
        },
        stop(at) { node.entry.stopAt = Math.min(node.entry.stopAt, at ?? ctx.currentTime) },
      }
      return node
    },
  }
  return { ctx, started }
}

/** The samples the started nodes play over context frames [0, frames); every frame by one node at most. */
function heard(started, frames) {
  const out = new Float32Array(frames)
  const written = new Uint8Array(frames)
  for (const { at, offset, duration, node, stopAt } of started) {
    for (const [name, v] of [['start', at * RATE], ['offset', offset * RATE], ['duration', duration * RATE + GUARD]]) {
      assert.ok(Math.abs(v - Math.round(v)) < 1e-6, `a node's ${name} is a whole number of frames (${v})`)
    }
    const first = Math.round(at * RATE)
    const from = Math.round(offset * RATE)
    const n = Math.min(Math.round(duration * RATE + GUARD), Math.max(0, Math.round(stopAt * RATE) - first))
    const data = node.buffer.getChannelData(0)
    assert.ok(from + n <= data.length, 'a node stays inside its buffer')
    for (let i = 0; i < n && first + i < frames; i++) {
      assert.equal(written[first + i], 0, `context frame ${first + i} is played by one node only`)
      written[first + i] = 1
      out[first + i] = data[from + i]
    }
  }
  return out
}

/** 60 s of timeline over an 80 s source: a cut, a pause, and a part played twice. Every sample value is unique. */
function build(store) {
  store.put('A', fakeAudioBuffer(80 * RATE, 1, RATE, (c, i) => i + 1))
  const segments = recalcOutputStarts([
    audioSegment({ id: 's1', bufferId: 'A', sourceStart: f(500), sourceEnd: f(40500) }),
    silenceSegment({ id: 's2', duration: 2 }),
    audioSegment({ id: 's3', bufferId: 'A', sourceStart: f(10250), sourceEnd: f(28250) }),
  ])
  return { segments, duration: 60, timeline: renderRegionToBuffer(segments, 0, 60, RATE, 1)[0] }
}

/**
 * A scheduler over `store`'s audio where chosen chunks are OUT OF MEMORY until
 * the test lets them arrive. `cold` holds chunk numbers of source A.
 */
function harness(store, { hidden = false } = {}) {
  const { ctx, started } = makeContext()
  const base = sourceAudio(ctx)
  const cold = new Set()
  const pending = new Map()   // chunk → [{ resolve, reject }]
  const holding = new Map()   // chunk → holds outstanding
  const events = []
  const isCold = piece => cold.has(piece.chunk)
  const audio = {
    resident: piece => !isCold(piece) && base.resident(piece),
    buffer: piece => (isCold(piece) ? null : base.buffer(piece)),
    hold(piece) {
      holding.set(piece.chunk, (holding.get(piece.chunk) ?? 0) + 1)
      let released = false
      const release = () => {
        if (released) return
        released = true
        holding.set(piece.chunk, holding.get(piece.chunk) - 1)
      }
      if (!isCold(piece)) return { release, ready: Promise.resolve() }
      const ready = new Promise((resolve, reject) => {
        pending.set(piece.chunk, [...(pending.get(piece.chunk) ?? []), { resolve, reject }])
      })
      return { release, ready }
    },
    clear: () => base.clear(),
  }
  const scheduler = createPlaybackScheduler({
    context: ctx,
    output: { name: 'out' },
    audio,
    timerMs: 0,
    isHidden: () => hidden,
    onTransport: (at, from) => events.push(['transport', at, from]),
    onWaiting: waiting => events.push(['waiting', waiting, ctx.currentTime]),
    onError: err => events.push(['error', err]),
  })
  /** Move the clock to `t` in `dt` frames, pumping at each. */
  const run = (t, dt = 0.016) => {
    while (ctx.currentTime < t - 1e-9) {
      ctx.currentTime = Math.min(t, ctx.currentTime + dt)
      scheduler.pump()
    }
  }
  /** A cold chunk lands: it is in memory, and whoever held it is told. */
  const arrive = async (chunk) => {
    cold.delete(chunk)
    for (const { resolve } of pending.get(chunk) ?? []) resolve()
    pending.delete(chunk)
    await null
    await null
  }
  const held = () => [...holding].filter(([, n]) => n > 0).map(([chunk]) => chunk).sort((a, b) => a - b)
  return { ctx, started, scheduler, cold, pending, events, run, arrive, held }
}

const ofKind = (events, kind) => events.filter(e => e[0] === kind)

/** `heard` must be `timeline` from frame `tl` laid at context frame `at`, `n` frames. */
function assertPlays(out, at, timeline, tl, n, label) {
  assert.deepEqual(out.subarray(at, at + n), timeline.subarray(tl, tl + n), label)
}

test('a pass gets its nodes a horizon ahead of the clock, and plays the timeline exactly', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, run, events } = harness(store)
    scheduler.start(segments, 0, null)

    // Chunks 0..10 of A start within 10 s of the clock (the first piece is half a chunk).
    assert.equal(started.length, 11, 'only the horizon is scheduled at Play')
    assert.ok(started.every(s => s.at <= SCHEDULE_HORIZON_SEC))
    let most = started.length
    let before = started.length
    for (let t = 1; t <= 59; t++) {
      run(t)
      assert.ok(started.every(s => s.at <= ctx.currentTime + SCHEDULE_HORIZON_SEC + 1e-9), 'nothing is scheduled past the horizon')
      assert.ok(started.length - before <= 2, 'a second of playback adds a node or two')
      before = started.length
      most = Math.max(most, scheduler.nodeCount)
    }
    assert.ok(most <= 13, `a handful of nodes exist at once (${most})`)
    assert.equal(scheduler.ended(), false)
    run(60.02)
    assert.equal(scheduler.ended(), true, 'the pass ends at the end of the timeline')

    const out = heard(started, 61 * RATE)
    assertPlays(out, 0, timeline, 0, 60 * RATE, 'the whole timeline, sample for sample')
    assert.ok(started.every(s => s.at - s.booked > 5 || s.booked === 0), 'each node was booked well before its time')
    assert.deepEqual(events, [['transport', 0, 0]])
    assert.equal(scheduler.positionAt(30.5), 30.5)
    assert.equal(scheduler.positionAt(75), 60, 'a finished pass holds at its end')
    scheduler.stop()
  })
})

test('chunks are held from the load-ahead until their node ends', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments } = build(store)
    const { scheduler, run, held } = harness(store)
    scheduler.start(segments, 0, null)
    // Timeline second t plays source second t + 0.5: chunks 0..20 sound within 20 s.
    const ahead = SCHEDULE_HORIZON_SEC + LOAD_AHEAD_SEC
    assert.deepEqual(held(), Array.from({ length: ahead + 1 }, (_, n) => n))
    run(5.6)
    assert.deepEqual(held(), Array.from({ length: 21 }, (_, n) => n + 6), 'chunks behind the playhead are let go, the next ones taken')
    // In the pause (40 to 42 s) and after it the second segment plays chunks 10..28.
    run(41)
    assert.deepEqual(held(), Array.from({ length: 19 }, (_, n) => n + 10))
    scheduler.stop()
    assert.deepEqual(held(), [], 'Stop lets go of everything')
  })
})

test('a chunk that loads before its piece is due costs nothing', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { started, scheduler, cold, pending, run, arrive, events } = harness(store)
    cold.add(15)
    scheduler.start(segments, 0, null)
    assert.ok(pending.has(15), 'it is asked for at Play, 14.5 s before it sounds')
    run(8)
    assert.equal(started.length, 15, 'pieces behind a chunk that is not here wait in order')
    await arrive(15)
    assert.equal(started.length, 19, 'its arrival tops the horizon up at once, with no frame in between')
    run(30)
    assertPlays(heard(started, 31 * RATE), 0, timeline, 0, 30 * RATE, 'continuous')
    assert.deepEqual(ofKind(events, 'waiting'), [])
    scheduler.stop()
  })
})

test('an underrun stalls where the audio runs out and resumes on the exact sample', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, cold, run, arrive, events } = harness(store)
    cold.add(15)
    scheduler.start(segments, 0, null)
    // Chunk 15 holds source 15.0 to 16.0 s = timeline 14.5 to 15.5 s.
    run(14.4)
    assert.equal(scheduler.waiting, false, 'not yet: its start is still ahead')
    run(14.6)
    assert.equal(scheduler.waiting, true)
    const stalled = ofKind(events, 'waiting')
    assert.equal(stalled.length, 1)
    assert.ok(stalled[0][2] >= 14.5 - 0.031 && stalled[0][2] <= 14.5, 'declared just before the piece was due')
    assert.equal(started.length, 15, 'nothing is started past the hole')
    run(17)
    assert.equal(scheduler.positionAt(ctx.currentTime), 14.5, 'the position holds at the stall')
    assert.equal(scheduler.ended(), false)
    assert.equal(scheduler.passEndsAt, Infinity)

    await arrive(15)
    assert.equal(scheduler.waiting, false, 'its arrival resumes playback')
    assert.deepEqual(ofKind(events, 'waiting').map(e => e[1]), [true, false])
    const resumed = started[15]
    assert.ok(Math.abs(resumed.at - (ctx.currentTime + 0.03)) < 1e-9, 'a moment ahead of the clock')
    const again = ofKind(events, 'transport').at(-1)
    assert.ok(Math.abs(again[1] - resumed.at) < 1e-9 && again[2] === 14.5, 'whatever follows the transport is told where it resumes')
    assert.ok(Math.abs(scheduler.positionAt(ctx.currentTime) - 14.5) < 1e-9, 'still holding until it sounds')

    run(64)
    assert.equal(scheduler.ended(), true)
    const out = heard(started, 64 * RATE)
    const at = Math.round(resumed.at * RATE)
    assertPlays(out, 0, timeline, 0, 14500, 'everything before the stall')
    assert.ok(out.subarray(14500, at).every(v => v === 0), 'nothing sounds during the stall')
    assertPlays(out, at, timeline, 14500, 60000 - 14500, 'then the rest, from the very sample it stopped before')
    assert.ok(Math.abs(scheduler.passEndsAt - (resumed.at + 45.5)) < 1e-9, 'the end moved by the length of the stall')
    scheduler.stop()
  })
})

test('Play from audio that is not in memory waits for it, then starts from the playhead', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, cold, run, arrive, events } = harness(store)
    cold.add(20)
    ctx.currentTime = 3
    scheduler.start(segments, 20, 30)
    assert.equal(started.length, 0)
    assert.equal(scheduler.waiting, true)
    assert.deepEqual(ofKind(events, 'waiting'), [['waiting', true, 3]])
    run(3.2)
    assert.equal(scheduler.positionAt(ctx.currentTime), 20, 'the playhead stays where Play was pressed')
    await arrive(20)
    assert.equal(scheduler.waiting, false)
    run(14)
    const at = Math.round(started[0].at * RATE)
    assert.ok(Math.abs(started[0].at - 3.23) < 1e-9)
    assertPlays(heard(started, 15 * RATE), at, timeline, 20000, 10000, 'the region, whole')
    assert.equal(scheduler.ended(), true)
    scheduler.stop()
  })
})

test('a clock that ran on with nothing pumping never starts a node late', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, run, events } = harness(store)
    scheduler.start(segments, 0, null)
    run(2)
    // The page froze for 15 s: the 10 s that were scheduled played out, then silence.
    ctx.currentTime = 17
    scheduler.pump()
    run(70)
    const resumed = started.find(s => s.booked >= 17)
    assert.ok(Math.abs(resumed.at - 17.03) < 1e-9, 'it picks up a moment ahead of the clock')
    const out = heard(started, 70 * RATE)
    const scheduledTo = 12500   // the horizon at 2 s: chunks to source 13.0 s = timeline 12.5 s
    assertPlays(out, 0, timeline, 0, scheduledTo, 'what was scheduled')
    assert.ok(out.subarray(scheduledTo, 17030).every(v => v === 0))
    assertPlays(out, 17030, timeline, scheduledTo, 60000 - scheduledTo, 'the rest from where it ran out: nothing skipped')
    assert.equal(ofKind(events, 'waiting').length, 0, 'a stall resumed in the same pump is not reported')
    assert.deepEqual(ofKind(events, 'transport').at(-1), ['transport', 17.03, 12.5])
    scheduler.stop()
  })
})

test('a loop books each repeat on the frame the pass ends, with the audio it starts on already held', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { started, scheduler, cold, pending, run, arrive, events, held } = harness(store)
    // Loop timeline 2 to 32 s (source chunks 2..32). Once chunk 2 has played it leaves memory.
    scheduler.start(segments, 2, 32, { loop: true, loopStart: 2 })
    run(8)
    assert.ok(!held().includes(2), 'the loop start was let go once it had played')
    cold.add(2)
    run(9.9)
    assert.ok(!pending.has(2), 'not asked for yet: the wrap is more than 20 s away')
    run(10.1)
    assert.ok(pending.has(2), 'asked for 20 s ahead of the wrap')
    await arrive(2)
    run(29.8)
    const before = started.length
    run(29.9)
    assert.ok(started.length > before, 'the repeat is booked just ahead of the seam')
    run(45)
    const out = heard(started, 45 * RATE)
    assertPlays(out, 0, timeline, 2000, 30000, 'the first pass')
    assertPlays(out, 30000, timeline, 2000, 15000, 'the repeat, on the next frame')
    assert.deepEqual(ofKind(events, 'waiting'), [])
    assert.deepEqual(ofKind(events, 'transport').map(e => e.slice(1)), [[0, 2], [30, 2]])
    assert.ok(Math.abs(scheduler.positionAt(31) - 3) < 1e-9, 'the position wraps')
    scheduler.stop()
  })
})

test('a loop whose start has not loaded by the seam stalls at the seam and wraps when it lands', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, cold, run, arrive, events } = harness(store)
    scheduler.start(segments, 2, 32, { loop: true, loopStart: 2 })
    run(8)
    cold.add(2)
    run(31)
    assert.equal(scheduler.waiting, true)
    assert.ok(Math.abs(scheduler.positionAt(ctx.currentTime) - 2) < 1e-9, 'holding at the loop start')
    await arrive(2)
    run(40)
    const resumed = started.find(s => s.booked >= 31)
    const out = heard(started, 40 * RATE)
    assertPlays(out, 0, timeline, 2000, 30000, 'the first pass, whole')
    const at = Math.round(resumed.at * RATE)
    assert.ok(out.subarray(30000, at).every(v => v === 0))
    assertPlays(out, at, timeline, 2000, 40000 - at, 'the repeat from its first sample')
    assert.deepEqual(ofKind(events, 'waiting').map(e => e[1]), [true, false])
    scheduler.stop()
  })
})

test('a loop shorter than the lookahead books as many repeats as the lookahead holds', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments, timeline } = build(store)
    const { started, scheduler, run } = harness(store, { hidden: true })
    // Hidden: repeats are booked 2.5 s ahead. A 1 s loop, pumped once a second.
    scheduler.start(segments, 5, 6, { loop: true, loopStart: 5 })
    assert.equal(started.length, 6, 'the pass and the two repeats that start within 2.5 s (two chunks each)')
    run(10, 1)
    const out = heard(started, 10 * RATE)
    for (let pass = 0; pass < 10; pass++) assertPlays(out, pass * 1000, timeline, 5000, 1000, `pass ${pass}`)
    assert.ok(Math.abs(scheduler.positionAt(7.25) - 5.25) < 1e-9)

    // Loop off: the pass sounding plays out, every booked repeat is cancelled.
    scheduler.setLoop(false)
    run(14, 1)
    const after = heard(started, 14 * RATE)
    assertPlays(after, 10000, timeline, 5000, 1000, 'the pass that was sounding plays out')
    assert.ok(after.subarray(11000).every(v => v === 0), 'and nothing after it')
    assert.equal(scheduler.ended(), true)
    scheduler.stop()
  })
})

test('a seam that went by unbooked starts the repeat afresh, not in the past', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, run } = harness(store)
    scheduler.start(segments, 5, 7, { loop: true, loopStart: 5 })
    run(1)
    ctx.currentTime = 2.4   // one long frame: the seam at 2 s was never booked
    scheduler.pump()
    run(4)
    const out = heard(started, 4 * RATE)
    assertPlays(out, 0, timeline, 5000, 2000, 'the first pass')
    assert.ok(out.subarray(2000, 2430).every(v => v === 0))
    assertPlays(out, 2430, timeline, 5000, 1570, 'the repeat from its start, on the clock')
    assert.ok(Math.abs(scheduler.positionAt(3) - 5.57) < 1e-9, 'and the position follows the audio')
    scheduler.stop()
  })
})

test('moving the end of a long region replans what has no node yet', async () => {
  await withChunkedStore(CHUNK, (store) => {
    const { segments, timeline } = build(store)
    const { started, scheduler, run } = harness(store)
    scheduler.start(segments, 0, 30)
    run(2)
    // Later, past the horizon: nothing to stop, more to schedule.
    scheduler.setRegion(0, 35.25)
    run(4)
    // Earlier, still past the horizon.
    scheduler.setRegion(0, 20.75)
    run(6)
    // Earlier, inside what is scheduled (to 15.5 s at this point).
    scheduler.setRegion(0, 9.125)
    run(7)
    // And out again, past what was stopped.
    scheduler.setRegion(0, 24.5)
    run(26)
    assert.equal(scheduler.ended(), true)
    const out = heard(started, 26 * RATE)
    assertPlays(out, 0, timeline, 0, 24500, 'one continuous pass to the final end')
    assert.ok(out.subarray(24500).every(v => v === 0), 'and not a sample past it')
    scheduler.stop()
  })
})

test('a region dragged while stalled resumes toward the new end, or ends', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started, scheduler, cold, run, arrive } = harness(store)
    cold.add(3)
    scheduler.start(segments, 0, 10)
    run(3)
    assert.equal(scheduler.waiting, true)   // at timeline 2.5 s
    scheduler.setRegion(0, 6)
    await arrive(3)
    run(8)
    const resumed = started.find(s => s.booked >= 3)
    const at = Math.round(resumed.at * RATE)
    const out = heard(started, 8 * RATE)
    assertPlays(out, at, timeline, 2500, 3500, 'to the new end')
    assert.ok(out.subarray(at + 3500).every(v => v === 0))
    assert.equal(scheduler.ended(), true)

    // The end dragged behind the stall with no loop: playback ends.
    cold.add(3)
    ctx.currentTime = 20
    scheduler.start(segments, 0, 10)
    run(23)
    assert.equal(scheduler.waiting, true)
    scheduler.setRegion(0, 1)
    assert.equal(scheduler.waiting, false)
    assert.equal(scheduler.ended(), true)
    scheduler.stop()
  })
})

test('audio that cannot be loaded stops playback and says so', async () => {
  await withChunkedStore(CHUNK, async (store) => {
    const { segments } = build(store)
    const { scheduler, cold, pending, run, events } = harness(store)
    cold.add(15)
    scheduler.start(segments, 0, null)
    run(1)
    const lost = new BufferLostError('A')
    for (const { reject } of pending.get(15)) reject(lost)
    await null
    await null
    assert.equal(scheduler.running, false)
    assert.deepEqual(ofKind(events, 'error'), [['error', lost]])
    scheduler.pump()   // a stopped scheduler ignores its pumps
    scheduler.stop()
  })
})

test('with the real store: what is held cannot be evicted, and the rest plays back from disk', async () => {
  const disk = new Map()
  let reads = 0
  const fakeDisk = {
    async write(id, chunks) { const parts = []; for await (const c of chunks) parts.push(Buffer.from(c)); disk.set(id, Buffer.concat(parts)) },
    async read(id, at, n) { reads++; const b = disk.get(id).subarray(at, at + n); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) },
    async size(id) { return disk.get(id)?.length ?? null },
    async remove(id) { disk.delete(id) },
  }
  await withChunkedStore(CHUNK, async (store) => {
    const { segments, timeline } = build(store)
    const { ctx, started } = makeContext()
    const waits = []
    const scheduler = createPlaybackScheduler({
      context: ctx, output: {}, timerMs: 0, isHidden: () => false,
      onWaiting: w => waits.push(w),
      onError: (err) => { throw err },
    })
    scheduler.start(segments, 0, null)
    store.setHot([])
    await store.evict('A')
    assert.equal(store.meta('A').residentChunks, 21, 'the 20 s ahead of the playhead stayed; the other 59 chunks left')
    assert.equal(disk.size, 59, 'only what left was written')

    // Play to the end, a frame at a time, letting the disk answer in between.
    let most = 0
    while (ctx.currentTime < 60.05) {
      ctx.currentTime += 0.016
      scheduler.pump()
      await new Promise(r => setImmediate(r))
      most = Math.max(most, store.meta('A').residentChunks)
    }
    assert.equal(scheduler.ended(), true)
    assertPlays(heard(started, 61 * RATE), 0, timeline, 0, 60 * RATE, 'the whole timeline, from memory and from disk')
    assert.deepEqual(waits, [], 'with no underrun')
    assert.ok(reads > 0)
    scheduler.stop()
    assert.equal(store.meta('A').pins, 0, 'Stop unpins everything')
  }, { disk: fakeDisk })
})
