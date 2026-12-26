/** The spectral view: its tile maths and where its tiles sit. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SPEC_ROWS, SPEC_TOP_DB, SPEC_FLOOR_DB, specFftSize, specMaxHz, fracToHz, hzToFrac, spectrogramTile,
  byteToDb, clampBoost, boostBytes, SPEC_BOOST_MAX_DB,
} from '../../src/audio/dsp/spectrogram.js'
import {
  TILE_COLS, framesPerColumn, visibleTiles, tileSpan, frameStarts, readTimeline, gatherFrames,
  audioKey,
} from '../../src/audio/spectrogramTiles.js'
import { spectralTicks } from '../../src/audio/spectralTicks.js'
import { sourceId } from '../helpers/sources.js'

const SR = 44100
const N = specFftSize(SR)

function sineFrames(hz, amp, cols) {
  const out = new Float32Array(cols * N)
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * (i % N)) / SR)
  return out
}
function brightestRow(tile, cols, col) {
  let best = 0
  for (let r = 1; r < SPEC_ROWS; r++) if (tile[r * cols + col] > tile[best * cols + col]) best = r
  return best
}
const rowOf = (scale, hz) => Math.floor(SPEC_ROWS * (1 - hzToFrac(scale, SR, hz)))

test('the axis maps both ways, and the log axis stops at 20 kHz', () => {
  for (const scale of ['log', 'linear']) {
    for (const hz of [60, 440, 3000, 12000]) {
      assert.ok(Math.abs(fracToHz(scale, SR, hzToFrac(scale, SR, hz)) - hz) < 1e-6)
    }
  }
  assert.equal(specMaxHz('log', SR), 20000)
  assert.equal(specMaxHz('linear', SR), SR / 2)
  assert.equal(specMaxHz('log', 16000), 8000)
})

test('a tone lights its own row, at its own level, on either axis', () => {
  for (const scale of ['log', 'linear']) {
    for (const hz of [1000, 6000]) {
      const tile = spectrogramTile(sineFrames(hz, 0.1, 4), { cols: 4, fftSize: N, sampleRate: SR, scale })
      const row = brightestRow(tile, 4, 2)
      assert.ok(Math.abs(row - rowOf(scale, hz)) <= 1, `${scale} ${hz}: row ${row}`)
      // 0.1 through a Hann window reads −32 dB.
      const expected = Math.round(((-32 - SPEC_FLOOR_DB) / (SPEC_TOP_DB - SPEC_FLOOR_DB)) * 255)
      assert.ok(Math.abs(tile[row * 4 + 2] - expected) <= 6, `${scale} ${hz}: ${tile[row * 4 + 2]} vs ${expected}`)
    }
  }
})

test('60 and 120 Hz are told apart on the log axis', () => {
  const a = brightestRow(spectrogramTile(sineFrames(60, 0.1, 1), { cols: 1, fftSize: N, sampleRate: SR }), 1, 0)
  const b = brightestRow(spectrogramTile(sineFrames(120, 0.1, 1), { cols: 1, fftSize: N, sampleRate: SR }), 1, 0)
  assert.ok(a - b >= 20, `rows ${a} and ${b}`)
})

test('silence is black, and a column keeps the loudest of its frames', () => {
  assert.ok(spectrogramTile(new Float32Array(2 * N), { cols: 2, fftSize: N, sampleRate: SR }).every(v => v === 0))
  // Column 0: silence then a tone. Column 1: silence twice.
  const frames = new Float32Array(4 * N)
  frames.set(sineFrames(1000, 0.5, 1), N)
  const tile = spectrogramTile(frames, { cols: 2, framesPerCol: 2, fftSize: N, sampleRate: SR })
  const row = rowOf('log', 1000)
  assert.ok(tile[row * 2] > 150)
  assert.equal(tile[row * 2 + 1], 0)
})

test('tiles sit on a grid fixed to the timeline', () => {
  const pps = 100
  assert.deepEqual(tileSpan(3, pps), { start: 7.68, end: 10.24 })
  assert.deepEqual(visibleTiles(2, 1000, pps, 60), [0, 1, 2, 3, 4])
  assert.deepEqual(visibleTiles(2, 1000, pps, 5), [0, 1], 'nothing past the end of the file')
  assert.deepEqual(visibleTiles(-1, 300, pps, 60), [0], 'the touch margin before 0 s holds no tile')
  assert.deepEqual(visibleTiles(0, 256, pps, 60), [0], 'a view ending on a tile edge does not ask for the next')
})

test('a zoomed-out column samples more frames, up to the cap', () => {
  assert.equal(framesPerColumn(1000, SR, N), 1)
  assert.equal(framesPerColumn(20, SR, N), 2)
  assert.equal(framesPerColumn(1, SR, N), 4)
  const starts = frameStarts(1, 100, SR, N, 2)
  assert.equal(starts.length, TILE_COLS * 2)
  // Column 0 of tile 1 covers 2.56–2.57 s; its two frames are centred at its quarters.
  assert.equal(starts[0], Math.round(2.5625 * SR) - N / 2)
  assert.equal(starts[1], Math.round(2.5675 * SR) - N / 2)
})

test('frames are read through the timeline: cuts, silence and the ends of the file', () => {
  const data = Float32Array.from({ length: 1000 }, (_, i) => i + 1)
  const buffer = { numberOfChannels: 1, getChannelData: () => data }
  const sr = 100
  // 2 s from 3 s of the source, 1 s of silence, then the source's first second.
  const segments = [
    { sourceBufferId: sourceId(buffer), sourceStart: 3, sourceEnd: 5, outputStart: 0 },
    { sourceBufferId: null, duration: 1, outputStart: 2 },
    { sourceBufferId: sourceId(buffer), sourceStart: 0, sourceEnd: 1, outputStart: 3 },
  ]
  const out = new Float32Array(8)
  readTimeline(segments, sr, 0, 198, out, 0, 8)
  assert.deepEqual([...out], [499, 500, 0, 0, 0, 0, 0, 0])
  const join = new Float32Array(4)
  readTimeline(segments, sr, 0, 298, join, 0, 4)
  assert.deepEqual([...join], [0, 0, 1, 2])
  const edges = gatherFrames(segments, sr, 0, Float64Array.from([-2, 398]), 4)
  assert.deepEqual([...edges], [0, 0, 301, 302, 99, 100, 0, 0])
})

test('frequency marks stay inside the lane, fewer with two lanes', () => {
  const log = spectralTicks('log', SR, 1)
  assert.deepEqual(log.map(t => t.label), ['50', '100', '200', '500', '1k', '2k', '5k', '10k'])
  assert.ok(log.every((t, i) => i === 0 || t.frac > log[i - 1].frac))
  assert.deepEqual(spectralTicks('log', SR, 2).map(t => t.label), ['100', '1k', '10k'])
  assert.deepEqual(spectralTicks('linear', SR, 1).map(t => t.label), ['5k', '10k', '15k', '20k'])
  assert.deepEqual(spectralTicks('linear', 16000, 1).map(t => t.label), ['5k'])
})

test('a low tone between two bins is drawn where it is, not on the nearer bin', () => {
  // Bins are 21.5 Hz apart; on the log axis a row near 100 Hz is ~2.5 Hz.
  // Tones 4 Hz apart inside one bin must land on rows that rise with them.
  const rows = []
  for (const hz of [96, 100, 104, 108, 112]) {
    const tile = spectrogramTile(sineFrames(hz, 0.5, 1), { cols: 1, fftSize: N, sampleRate: SR, scale: 'log' })
    // A byte is 0.35 dB, so the peak is a few equal rows: take their middle.
    const top = Math.max(...tile)
    const peak = [...tile].map((v, r) => (v === top ? r : -1)).filter(r => r >= 0)
    const row = (peak[0] + peak[peak.length - 1]) / 2
    assert.ok(Math.abs(row - rowOf('log', hz)) <= 2, `${hz} Hz drawn at row ${row}, belongs at ${rowOf('log', hz)}`)
    rows.push(row)
  }
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i] < rows[i - 1], `rows ${rows} do not rise with the tone`)
})

test('bytes read back as dB, and brightness is whole steps inside its range', () => {
  assert.equal(byteToDb(0), null)
  assert.equal(byteToDb(255), SPEC_TOP_DB)
  assert.ok(Math.abs(byteToDb(128) - (SPEC_FLOOR_DB + (128 / 255) * 90)) < 1e-9)
  assert.equal(clampBoost(-6), 0)
  assert.equal(clampBoost(7), 6)
  assert.equal(clampBoost(999), SPEC_BOOST_MAX_DB)
  assert.equal(clampBoost('junk'), 0)
  assert.equal(boostBytes(0), 0)
  assert.equal(boostBytes(18), 51)
})

test('the audio key changes when an edge moves by one sample', () => {
  const seg = (start, end) => [{ sourceBufferId: 'a', sourceStart: start, sourceEnd: end }]
  assert.notEqual(audioKey(seg(0, 1)), audioKey(seg(1 / 48000, 1)))
  assert.equal(audioKey(seg(0.5, 1)), audioKey(seg(0.5, 1)))
  const gap = d => [{ sourceBufferId: null, silence: true, duration: d }]
  assert.notEqual(audioKey(gap(1)), audioKey(gap(1 + 1 / 48000)))
})
