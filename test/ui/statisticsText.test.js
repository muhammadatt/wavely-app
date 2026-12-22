import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clock, statisticsText } from '../../src/audio/statisticsText.js'

const card = (label, unit, value, extra = {}) =>
  ({ label, unit, value, limit: '', verdict: null, ...extra })

const base = {
  fileName: 'take 3.wav',
  region: { start: 0, end: 61.5, whole: true },
  headline: {
    lufs: card('Loudness', 'LUFS', '-19.2'),
    peak: card('Peak', 'dBFS', '-3.0', { atS: 2.5 }),
    noise: card('Noise floor', 'dBFS RMS', '-62.1', { atS: 10, note: '' }),
    average: card('Average level', 'dBFS RMS', '-21.0'),
  },
  compareLabel: '',
  compareNote: '',
  channels: ['Mono'],
  rows: [{ label: 'True peak', unit: 'dBTP', cells: ['-2.8'] }],
  clipped: { cells: ['0'] },
  silenceNote: '',
}

test('statistics text: whole mono file, no comparison', () => {
  assert.equal(statisticsText(base), [
    'take 3.wav',
    'Whole file, 1:01.500',
    '',
    'Loudness: -19.2 LUFS',
    'Peak: -3.0 dBFS at 0:02.500',
    'Noise floor: -62.1 dBFS RMS at 0:10.000',
    'Average level: -21.0 dBFS RMS',
    '',
    'Mono',
    'True peak: -2.8 dBTP',
    'Possibly clipped samples: 0',
  ].join('\n'))
})

test('statistics text: a selection gives times in the file, stereo names its channels', () => {
  const text = statisticsText({
    ...base,
    region: { start: 60, end: 70, whole: false },
    channels: ['Left', 'Right'],
    rows: [{ label: 'DC offset', unit: '%', cells: ['0.00', '0.12'] }],
    clipped: { cells: ['0', '1,204'] },
    silenceNote: '1.2 s of digital silence left out of the noise floor',
  })
  assert.match(text, /^Selection, 1:00\.000 to 1:10\.000$/m)
  assert.match(text, /^Peak: -3\.0 dBFS at 1:02\.500$/m)
  assert.match(text, /^Per channel\nDC offset: Left 0\.00, Right 0\.12 %\nPossibly clipped samples: Left 0, Right 1,204$/m)
  assert.match(text, /\n\n1\.2 s of digital silence left out of the noise floor$/)
})

test('statistics text: a figure that could not be read says so, with its reason', () => {
  const noise = card('Noise floor', 'dBFS RMS', '—', { atS: null, note: 'Needs at least half a second' })
  const text = statisticsText({ ...base, headline: { ...base.headline, noise } })
  assert.match(text, /^Noise floor: none \(Needs at least half a second\)$/m)
})

test('statistics text: the comparison appears only when one is chosen', () => {
  assert.doesNotMatch(statisticsText(base), /Compared/)
  const lufs = { ...base.headline.lufs, limit: 'Target: -16', verdict: { ok: null, text: '3.2 dB quieter' } }
  const text = statisticsText({ ...base, compareLabel: 'Podcast', headline: { ...base.headline, lufs } })
  assert.match(text, /\n\nCompared with Podcast\nLoudness: target -16 \(3\.2 dB quieter\)\n\n/)
})

test('statistics text: clock carries and shows hours', () => {
  assert.equal(clock(59.9996), '1:00.000')
  assert.equal(clock(3723.456), '1:02:03.456')
})
