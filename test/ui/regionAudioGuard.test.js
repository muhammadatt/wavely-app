/**
 * Every read of timeline samples must have its audio in memory first
 * (docs/disk-backed-audio-stage-2.md, 4.2). The readers are synchronous and
 * throw on a chunk that is on disk, and only the chunks round the playhead and
 * the selection's edges are sure to be there, so a call to a reader belongs
 * INSIDE one of the wrappers that load and pin its region:
 *
 *   withRegionAudio / withSpansAudio / whenRegionAudio / whenSpansAudio /
 *   readIfLoaded (audio/regionAudio.js), the editor's editWithAudio, and the
 *   `read` handed to renderUpstream (it reads a scratch source, never on disk)
 *
 * This test finds every call of a reader in src/ that is not lexically inside
 * such a wrapper. Each one left is listed in ALLOWED with why it is safe. The
 * list only shrinks: a new entry needs the same kind of reason, and an entry
 * whose call has gone must be deleted (the test says so).
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

const READERS = [
  'renderRegionToBuffer', 'regionPeakDb', 'regionAlignDb', 'measureBandSpectrum', 'readTimeline', 'gatherFrames',
  'readTimelineEnvelope', 'zeroCrossingNear', 'selectionToZero', 'smoothJoins', 'joinPatch', 'clipToMono',
  // A window of a region read, and the step readers (regionAudio.js): a
  // generator that names each span before it reads it, safe only under a
  // driver that loads what it names.
  'renderRegionFrames', 'regionPeakSteps', 'regionAlignSteps', 'bandSpectrumSteps',
]
const WRAPPERS = [
  'withRegionAudio', 'withSpansAudio', 'whenRegionAudio', 'whenSpansAudio', 'readIfLoaded', 'editWithAudio',
  'renderUpstream', 'whenRegionSteps', 'withRegionSteps', 'readInSteps',
]

/** file → { reader: [count, why] }: direct calls outside a wrapper, each with its reason. */
const ALLOWED = {
  // ── One reader calling another ──
  'src/audio/zeroCross.js': {
    zeroCrossingNear: [3, 'selectionToZero (a reader, wrapped by its caller) twice; zeroCrossingIfLoaded after it has checked the audio is in memory'],
  },
  'src/audio/spectrogramTiles.js': {
    readTimeline: [1, 'gatherFrames, a reader wrapped by its caller (spectrogramCache.js)'],
  },
  'src/audio/analysisWindow.js': {
    regionPeakSteps: [2, 'its own definition, and regionPeakDb running it plainly: a reader, wrapped by its caller'],
    regionAlignSteps: [2, 'its own definition, and regionAlignDb running it plainly: a reader, wrapped by its caller'],
  },
  'src/audio/saturationBenchAnalysis.js': {
    bandSpectrumSteps: [2, 'its own definition, and measureBandSpectrum running it plainly: a reader, wrapped by its caller'],
  },
  'src/audio/regionRender.js': {
    renderRegionFrames: [1, 'renderRegionToBuffer, a reader wrapped by its caller'],
  },
  'src/audio/regionAudio.js': {
    renderRegionFrames: [1, 'readRegionFrames for a window that lies wholly outside the timeline: it reads no source, only zeros'],
  },
  'src/audio/joins.js': {
    joinPatch: [1, 'smoothJoins, a reader wrapped by its caller'],
  },
  // ── Wrapped, but not lexically ──
  'src/audio/spectrogramCache.js': {
    gatherFrames: [1, '`send`, which pump() hands to withRegionAudio'],
  },
  'src/composables/useEditorState.js': {
    smoothJoins: [1, 'smoothJoinsAt: every caller holds the audio round its joins (editWithAudio, applyToRegion\'s edge holds); a miss is caught and logged, the join left plain'],
  },
}

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) sourceFiles(path, out)
    else if (/\.(js|vue)$/.test(name)) out.push(path)
  }
  return out
}

/** The source with comments and string contents blanked out, same length. */
function codeOnly(text) {
  const out = text.split('')
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ' }
  let i = 0
  while (i < text.length) {
    const two = text.slice(i, i + 2)
    if (two === '//') {
      const end = text.indexOf('\n', i)
      const to = end < 0 ? text.length : end
      blank(i, to)
      i = to
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2)
      const to = end < 0 ? text.length : end + 2
      blank(i, to)
      i = to
    } else if (text[i] === '\'' || text[i] === '"') {
      const quote = text[i]
      let j = i + 1
      while (j < text.length && text[j] !== quote && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1
      blank(i + 1, j)
      i = j + 1
    } else {
      i++
    }
  }
  return out.join('')
}

/** [from, to) of the argument list of each wrapper call. */
function wrapperSpans(code) {
  const spans = []
  const re = new RegExp(`\\b(?:${WRAPPERS.join('|')})\\(`, 'g')
  for (let m; (m = re.exec(code));) {
    let depth = 1
    let j = m.index + m[0].length
    while (j < code.length && depth > 0) {
      if (code[j] === '(') depth++
      else if (code[j] === ')') depth--
      j++
    }
    spans.push([m.index, j])
  }
  return spans
}

function unwrappedCalls() {
  const found = {}
  for (const path of sourceFiles(join(root, 'src'))) {
    const code = codeOnly(readFileSync(path, 'utf8'))
    const spans = wrapperSpans(code)
    const re = new RegExp(`(?<![.\\w])(${READERS.join('|')})\\(`, 'g')
    for (let m; (m = re.exec(code));) {
      // Its definition is not a call.
      if (/function\s+$/.test(code.slice(Math.max(0, m.index - 12), m.index))) continue
      if (spans.some(([from, to]) => m.index > from && m.index < to)) continue
      const file = relative(root, path)
      found[file] ??= {}
      found[file][m[1]] = (found[file][m[1]] ?? 0) + 1
    }
  }
  return found
}

test('every reader of timeline samples is called inside a wrapper that loads its audio, or is listed with a reason', () => {
  const found = unwrappedCalls()
  const problems = []
  for (const [file, readers] of Object.entries(found)) {
    for (const [reader, count] of Object.entries(readers)) {
      const allowed = ALLOWED[file]?.[reader]?.[0] ?? 0
      if (count > allowed) {
        problems.push(`${file}: ${count} call(s) of ${reader} outside a wrapper (${allowed} allowed). Wrap the read in withRegionAudio (audio/regionAudio.js).`)
      }
    }
  }
  for (const [file, readers] of Object.entries(ALLOWED)) {
    for (const [reader, [count, why]] of Object.entries(readers)) {
      assert.ok(why.length > 10, `${file}: ${reader} needs a reason`)
      const now = found[file]?.[reader] ?? 0
      if (now < count) problems.push(`${file}: ALLOWED lists ${count} of ${reader}, found ${now}. Lower or delete the entry.`)
    }
  }
  assert.deepEqual(problems, [])
})

/**
 * The functions that copy samples out of the store. A module that calls one
 * is a READER: its exported functions belong in READERS above, so their calls
 * are checked. This list is the modules known to be readers (or to check that
 * the audio is in memory before they read).
 */
const SAMPLE_ACCESS = ['copySamples', 'sourceSamples', 'forEachRun', 'sourcePieces', 'sourceBuffer', 'segmentBuffer', 'chunkBuffer']
const READER_MODULES = new Set([
  'src/audio/sources.js', // the functions themselves
  'src/platform/sourceStore.js',
  'src/audio/regionRender.js', // renderRegionToBuffer
  'src/audio/analysisWindow.js', // regionPeakDb, regionAlignDb
  'src/audio/saturationBenchAnalysis.js', // measureBandSpectrum
  'src/audio/spectrogramTiles.js', // readTimeline, gatherFrames
  'src/audio/timelineEnvelope.js', // readTimelineEnvelope
  'src/audio/zeroCross.js', // zeroCrossingNear, selectionToZero
  'src/audio/joins.js', // joinPatch, smoothJoins
  'src/audio/monoClip.js', // clipToMono
  'src/audio/renderer.js', // draws: falls back to the peak cache when the samples are on disk
  'src/audio/clips.js', // compactClips: copies only pieces that are in memory
  'src/audio/regionAudio.js', // asks which chunks are in memory
  'src/audio/playbackPlan.js', // planPlayback attaches buffers; the scheduler holds its chunks first
  'src/audio/playbackScheduler.js',
])

test('only the known reader modules touch samples directly', () => {
  const others = []
  const re = new RegExp(`(?<![.\\w])(${SAMPLE_ACCESS.join('|')})\\(`)
  for (const path of sourceFiles(join(root, 'src'))) {
    const file = relative(root, path)
    if (READER_MODULES.has(file)) continue
    if (re.test(codeOnly(readFileSync(path, 'utf8')))) others.push(file)
  }
  assert.deepEqual(others, [], 'a new reader: add its functions to READERS and the module to READER_MODULES')
})

test('the matcher: comments and strings are not calls, and a call inside a wrapper\'s arguments is wrapped', () => {
  const code = codeOnly(`
    // renderRegionToBuffer(a)
    const s = 'regionPeakDb(x)'
    withRegionAudio(segments, 0, 1, () => renderRegionToBuffer(segments, 0, 1, rate, (1)))
    regionAlignDb(segments)
  `)
  assert.equal(code.includes('regionPeakDb'), false)
  assert.equal((code.match(/renderRegionToBuffer/g) ?? []).length, 1)
  const [[from, to]] = wrapperSpans(code)
  assert.ok(code.indexOf('renderRegionToBuffer') > from && code.indexOf('renderRegionToBuffer') < to)
  assert.ok(code.indexOf('regionAlignDb') > to)
})
