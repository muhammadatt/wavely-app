/**
 * The beat slicer's wiring (src/composables/useSlicer.js).
 *
 * The detector itself is tested in test/dsp/transientDetect.test.js; the scan
 * runs on a worker and the composable needs a browser, so what is pinned here
 * is the contract between them. `npm run smoke` opens the panel.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  TRANSIENT_DEFAULTS, sliceSpans, findTransients,
} from '../../src/audio/dsp/transientDetect.js'
import { findPhrases } from '../../src/audio/dsp/phraseDetect.js'

const src = readFileSync(
  new URL('../../src/composables/useSlicer.js', import.meta.url), 'utf8')

test('the slicer marks RANGES, not points — only ranges become files', () => {
  // Points would give a producer something that cannot be exported or split
  // without a second step.
  assert.match(src, /replaceSliceRanges\(spans/)
  assert.match(src, /IT MARKS SLICES, NOT HITS/)
})

test('region-local times are offset back into timeline time', () => {
  // The same trap as the phrase scan: the worker reports from the region's
  // start, so without this every slice would land at the top of the file.
  assert.match(src, /start: span\.start \+ s\.start/)
  assert.match(src, /end: span\.start \+ s\.end/)
})

test('the scan pins its document, since it commits after an await', () => {
  const pin = src.indexOf('pinActiveDocument')
  const check = src.indexOf('pin.check()')
  const commit = src.indexOf('replaceSliceRanges(spans')
  assert.ok(pin > -1 && check > pin && commit > check)
})

test('a refused edit is checked before the scan, not read off the result', () => {
  // Scoped to the function: `findRegionTransients` also appears in the import
  // at the top of the file, which is before everything.
  const body = src.slice(src.indexOf('function sliceAtTransients'))
  const guard = body.indexOf('editBlockedByProcessing()')
  const scan = body.indexOf('await findRegionTransients')
  assert.ok(guard > -1, 'the guard is there')
  assert.ok(scan > -1, 'and the scan')
  assert.ok(guard < scan, 'and the guard comes first')
})

test('the settings are kept per browser and validated on the way back', () => {
  // The store lives in its own module because TWO things read it — this panel
  // and transient navigation — and the hits you step through have to be the
  // slices you would get.
  const store = readFileSync(
    new URL('../../src/composables/slicerSettings.js', import.meta.url), 'utf8')
  assert.match(store, /wavely:slicer-settings/)
  assert.match(store, /normalizeTransientSettings/)
  assert.match(src, /slicerSettings/, 'and the slicer reads that one')
  const nav = readFileSync(
    new URL('../../src/composables/useTransientNav.js', import.meta.url), 'utf8')
  assert.match(nav, /slicerSettings/, 'and so does navigation')
})

test('it records that it replaces Cool Edit\'s rise detector, and why', () => {
  assert.match(src, /Decibel Rise/, 'what the old one was')
  assert.match(src, /sustained bassline/, 'and the case it could not do')
})

test('one scan is one undo step', () => {
  // replaceSliceRanges commits once (markerState.test.js pins that). Here,
  // that the slicer calls it once rather than committing per slice.
  assert.equal((src.match(/replaceSliceRanges\(spans/g) ?? []).length, 1)
})

// ── The claim the feature exists for, end to end on the two detectors ───────

test('THE SLICER FINDS WHAT THE LEVEL DETECTOR CANNOT, and both are real here', () => {
  // Hits over a sustained tone: a level detector sees one unbroken phrase, a
  // rise detector would see no rise, spectral flux sees eight hits. Measured in
  // the browser too: 1 range against 8 on the same file.
  const SR = 48000
  let seed = 11
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1
  const n = Math.round(4 * SR)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = rnd() * 10 ** (-66 / 20)
  for (let k = 0; k < 8; k++) {
    const at = Math.round(k * 0.5 * SR)
    for (let i = 0; i < Math.round(0.06 * SR) && at + i < n; i++) {
      const e = Math.exp(-i / (0.012 * SR))
      ch[at + i] += e * 0.6 * Math.sin((2 * Math.PI * 90 * i) / SR) + e * 0.25 * rnd()
    }
  }
  for (let i = 0; i < n; i++) ch[i] += 10 ** (-12 / 20) * Math.SQRT2 * Math.sin((2 * Math.PI * 55 * i) / SR)

  assert.ok(findPhrases([ch], SR).length <= 1,
    'the level detector cannot separate these')
  const hits = findTransients([ch], SR, TRANSIENT_DEFAULTS)
  assert.equal(hits.length, 7, 'the transient detector finds them (beat 0 aside)')
  assert.equal(sliceSpans(hits, 4).length, 8, 'and they slice the bar into eight')
})

// ── Its own tool, not a card in Markers (owner, December 2026) ──────────────

test('the Beat Slicer is a rail tool of its own', async () => {
  const reg = readFileSync(
    new URL('../../src/ui/registry.js', import.meta.url), 'utf8')
  assert.match(reg, /id: 'beat-slicer'/)
  assert.match(reg, /component: SlicerPanel/)
})

test('and the markers panel no longer carries it', () => {
  const panel = readFileSync(
    new URL('../../src/components/panels/MarkersPanel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /useSlicer/,
    'slicing a loop and annotating a read are different jobs')
  assert.doesNotMatch(panel, /sliceAtTransients/)
})

test('the slices are ORDINARY RANGES, so Markers still owns them', () => {
  // The separation is of the way in, not of the model: a second kind of
  // object would need its own list, split and export.
  assert.match(src, /replaceSliceRanges/)
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /useMarkers/, 'it reads the shared marker list')
})

test('its settings are collapsed until asked for', () => {
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /const showSettings = ref\(false\)/)
  assert.match(panel, /v-if="showSettings"/)
})

// ── Look before you slice (December 2026 review) ────────────────────────────

test('the panel previews the hits, and the preview cannot cancel the commit', () => {
  // Slicing was blind: Sensitivity had no feedback until ranges were made.
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /watchPreview\(\)/, 'the panel starts the preview')
  assert.match(src, /owner: 'preview'/, 'on a worker job of its own')
  assert.match(src, /onScopeDispose/, 'and it is cleared when the panel closes')
  const area = readFileSync(
    new URL('../../src/components/WaveformArea.vue', import.meta.url), 'utf8')
  assert.match(area, /hitLines: slicerPreview\.active/, 'the waveform draws it')
})

test('the preview does not re-scan when its own slices are marked', () => {
  // Keyed on the audio, the span and the settings — not the markers or the
  // revision, which a marker commit bumps.
  const watched = src.slice(src.indexOf('function watchPreview'))
  const deps = watched.slice(watched.indexOf('watch('), watched.indexOf('{ immediate: true }'))
  assert.match(deps, /state\.segments/)
  assert.doesNotMatch(deps, /state\.markers|state\.revision/)
})

test('nothing still offers Split at markers, which was removed', () => {
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /rename, split or export/)
})

test('a selection the step buttons made is not taken for a region to slice', async () => {
  // Play this slice selected a quarter of a second, and the preview then
  // scanned only that: "0 hits found" on a loop full of them.
  const { isNavSelection, noteNavSelection } = await import('../../src/composables/slicerPreview.js')
  noteNavSelection({ start: 0.74, end: 1 })
  assert.equal(isNavSelection({ start: 0.74, end: 1 }), true)
  assert.equal(isNavSelection({ start: 0.5, end: 1 }), false, 'a selection of your own still bounds the scan')
  assert.equal(isNavSelection(null), false)
  noteNavSelection(null)
  assert.equal(isNavSelection({ start: 0.74, end: 1 }), false)
  assert.match(src, /if \(sel && isNavSelection\(sel\)\)/)
  const nav = readFileSync(
    new URL('../../src/composables/useTransientNav.js', import.meta.url), 'utf8')
  assert.match(nav, /noteNavSelection\(next\)[\s\S]*?setSelection\(next\.start/, 'Extend notes its selection BEFORE setting it')
  assert.match(nav, /noteNavSelection\(slice\)[\s\S]*?setSelection\(slice\.start/, 'and so does Play: noted after, every press re-scanned')
})

test('Play pressed again replays the slice; Prev / Next let go of it', async () => {
  // Playback leaves the playhead at the slice's end, which is the next
  // slice's start, so a second press played the NEXT slice.
  const { notePlayedSlice, playedSliceFor } = await import('../../src/composables/slicerPreview.js')
  notePlayedSlice({ start: 0, end: 0.5 })
  assert.deepEqual(playedSliceFor({ start: 0, end: 0.5 }), { start: 0, end: 0.5 })
  assert.equal(playedSliceFor({ start: 0.2, end: 0.5 }), null, 'a different selection is not it')
  assert.equal(playedSliceFor(null), null)
  notePlayedSlice(null)
  assert.equal(playedSliceFor({ start: 0, end: 0.5 }), null)
  const nav = readFileSync(
    new URL('../../src/composables/useTransientNav.js', import.meta.url), 'utf8')
  assert.match(nav, /const replay = playedSliceFor\(state\.selection\)/)
  assert.match(nav, /found = replay \?\? \(useMarked/)
  // …and Next after a Play is the slice AFTER the played one, not two on.
  assert.match(nav, /stepTarget\(list, played\?\.start \?\? state\.playhead, dir/)
})

test('the slicer panel exports, and its count line never collapses', () => {
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /<ExportRangesDialog v-if="exportOpen" \/>/)
  assert.match(panel, /@click="openExport"/)
  assert.match(panel, /\.sl-last \{[^}]*min-height/s, 'the line keeps its height while a scan runs')
  assert.match(panel, /class="sl-step"[\s\S]*?Prev[\s\S]*?Play[\s\S]*?Next/, 'Prev, Play, Next on one row')
})

test('the primary button is the next step: Slice, then Export, then Re-slice', () => {
  // none → Slice at hits (primary); current → Re-slice off, Export primary;
  // stale (the hits moved) → Re-slice primary again.
  assert.match(src, /if \(!slicerPreview\.ready \|\| !span\) return made\.length \? 'current' : 'none'/, 'a running scan never flashes stale')
  assert.match(src, /if \(!sliceRangesWouldChange\(spans, span\)\) return 'current'/)
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /:color="settled \? 'ghost' : 'primary'"[\s\S]*?@click="sliceAtTransients"/)
  assert.match(panel, /:color="settled \? 'primary' : 'ghost'"[\s\S]*?@click="openExport"/)
  assert.match(panel, /<span v-else>Re-slice<\/span>/)
})

// ── Review fixes (PR 251) ────────────────────────────────────────────────────
test('re-slicing a selection clips an old slice that straddles its edge', async () => {
  const { createMarker, replaceSlices, isSlice, SLICE_KIND } = await import('../../src/audio/markers.js')
  const slice = (start, end, name = '') => createMarker(start, { end, name, kind: SLICE_KIND })
  const old = [slice(0, 1, 'A'), slice(1, 2, 'B'), slice(2, 3, 'C')]
  // Re-slice 1.5–2.5: B and C each straddle an edge.
  const r = replaceSlices(old, [{ start: 1.5, end: 2 }, { start: 2, end: 2.5 }], { start: 1.5, end: 2.5 })
  assert.equal(r.changed, true)
  const ranges = r.markers.filter(isSlice).map(m => [m.start, m.end])
  assert.deepEqual(ranges, [[0, 1], [1, 1.5], [1.5, 2], [2, 2.5], [2.5, 3]])
  for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i][0] >= ranges[i - 1][1], 'no two slices overlap')
  assert.equal(r.markers.find(m => m.start === 1).name, 'B', 'what is left outside keeps its name')

  // One old slice reaching past both ends leaves a piece on each side.
  const wide = replaceSlices([slice(0, 4, 'W')], [{ start: 1, end: 2 }, { start: 2, end: 3 }], { start: 1, end: 3 })
  assert.deepEqual(wide.markers.map(m => [m.start, m.end]), [[0, 1], [1, 2], [2, 3], [3, 4]])
})

test('a re-slice that matches what is marked changes nothing, imported ranges included', async () => {
  const { createMarker, replaceSlices, SLICE_KIND } = await import('../../src/audio/markers.js')
  const marked = [
    createMarker(0, { end: 1 }), // hand-made or imported: not a slice
    createMarker(1, { end: 2, kind: SLICE_KIND }),
  ]
  const r = replaceSlices(marked, [{ start: 0, end: 1 }, { start: 1, end: 2 }], { start: 0, end: 2 })
  assert.equal(r.changed, false, 'so the panel reads these as up to date')
})

test('the slicer asks the commit whether its slices are up to date', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../../src/composables/useSlicer.js', import.meta.url), 'utf8')
  assert.match(src, /sliceRangesWouldChange\(spans, span\)/)
  assert.doesNotMatch(src, /SLICE_MATCH_S/, 'no tolerance of its own to disagree with the zero-crossing snap')
  assert.match(src, /if \(slicerPreview\.failed\) return made\.length \? 'stale' : 'none'/,
    'a failed preview must not disable Re-slice')
  assert.match(src, /slicerPreview\.failed = !err\?\.cancelled/)
})

test('a range held by its span cannot be dragged out, and a pinch ends a marker drag', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../../src/components/WaveformArea.vue', import.meta.url), 'utf8')
  assert.match(src, /markerDragOut\.value = d\.edge !== 'body' && isDropOut\(/)
  assert.match(src, /if \(left\) \{\s*draggingMarkerTime\.value = d\.at/, 'carried out of the lane, a range goes back')
  const pinch = src.slice(src.indexOf('if (touches.size === 2) {'), src.indexOf("kind: 'pinch',", src.indexOf('if (touches.size === 2) {')))
  assert.match(pinch, /if \(draggingMarker\.value\) handleMarkerUp\(true\)/)
})

// ── Copilot review (PR 251) ──────────────────────────────────────────────────
test('a name follows its hit when the old slice straddled the re-sliced span', async () => {
  const { createMarker, replaceSlices, SLICE_KIND } = await import('../../src/audio/markers.js')
  const old = [createMarker(2, { end: 3, name: 'Snare', kind: SLICE_KIND })]
  const r = replaceSlices(old, [{ start: 1.5, end: 2 }, { start: 2, end: 2.5 }], { start: 1.5, end: 2.5 })
  assert.equal(r.markers.find(m => m.start === 2).name, 'Snare')
  assert.equal(r.markers.find(m => m.start === 2.5).name, '', 'the piece left outside is not that hit')
  // No new slice starts at the old hit: the piece keeps the name.
  const kept = replaceSlices(old, [{ start: 1.5, end: 2.5 }], { start: 1.5, end: 2.5 })
  assert.equal(kept.markers.find(m => m.start === 2.5).name, 'Snare')
})

test('the slicer: own owner for the commit, cut lines from the slices, early invalidation', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../../src/composables/useSlicer.js', import.meta.url), 'utf8')
  assert.match(src, /\{ owner: 'commit' \}/)
  assert.match(src, /slicerPreview\.cuts = sliceSpans\(/)
  assert.match(src, /seq\+\+\n\s*slicerPreview\.scanning = true\n\s*clearTimeout\(timer\)/, 'an in-flight scan is stale the moment a setting moves')
  assert.match(src, /chosen && chosen\.segments === state\.segments \? chosen\.span : whole/, 'Play keeps the region chosen before it')
  assert.match(src, /spans\.length <= 1 && !slicedHere\.value\.length/, 'a one-slice result still replaces old slices')
  const wave = await readFile(new URL('../../src/components/WaveformArea.vue', import.meta.url), 'utf8')
  assert.match(wave, /hitLines: slicerPreview\.active \? slicerPreview\.cuts : \[\]/)
  assert.match(wave, /Math\.min\(placed, Math\.max\(0, totalDuration\.value - d\.length\)\)/)
})

// ── A slice edited by hand ──────────────────────────────────────────────────

test('a slice changed by hand is not "the hits have changed"', async () => {
  // Shortening one slice made Re-slice a change, and the panel called that
  // moved hits. The hits have changed only when the scan gives other slices
  // than it did when these were marked.
  const { noteSliceBaseline, matchesSliceBaseline, sliceBaselines } =
    await import('../../src/composables/slicerPreview.js')
  const span = { start: 0, end: 2 }
  const spans = [{ start: 0, end: 0.5 }, { start: 0.5, end: 1.2 }, { start: 1.2, end: 2 }]
  assert.equal(matchesSliceBaseline('doc', span, spans), false, 'nothing noted yet')
  noteSliceBaseline('doc', span, spans)
  assert.equal(matchesSliceBaseline('doc', span, spans.map(s => ({ ...s }))), true)
  assert.equal(matchesSliceBaseline('other', span, spans), false, 'per file')
  assert.equal(matchesSliceBaseline('doc', { start: 0, end: 1.5 }, spans), false, 'another region')
  assert.equal(matchesSliceBaseline('doc', span, spans.slice(0, 2)), false, 'a hit gone')
  assert.equal(matchesSliceBaseline('doc', span,
    [spans[0], { start: 0.5, end: 1.25 }, { start: 1.25, end: 2 }]), false, 'a hit moved')
  // An undone Re-slice brings back slices this scan never marked: not an edit.
  noteSliceBaseline('doc', span, spans, ['a', 'b', 'c'])
  assert.equal(matchesSliceBaseline('doc', span, spans, ['a', 'c']), true, 'an edited or deleted slice keeps to the ids')
  assert.equal(matchesSliceBaseline('doc', span, spans, ['a', 'old']), false, 'a slice from another scan')
  sliceBaselines.delete('doc')

  assert.match(src, /matchesSliceBaseline\(appState\.activeDocumentId, span, spans, made\.map\(m => m\.id\)\)/)
  assert.match(src, /sliceState\.value === 'current' && slicerPreview\.ready && slicedHere\.value\.length/,
    'the baseline is noted only while the slices are exactly the hits')
  const panel = readFileSync(
    new URL('../../src/components/panels/SlicerPanel.vue', import.meta.url), 'utf8')
  assert.match(panel, /sliceState === 'edited'">[\s\S]*?with your changes/)
  assert.match(panel, /:disabled="!hasFile \|\| scanning \|\| sliceState === 'current'"/,
    'Re-slice stays available to put edited slices back')
})

test('Play plays a marked slice at the length it has now', async () => {
  const { markedSliceAt } = await import('../../src/audio/transientNav.js')
  const slice = (id, start, end) => ({ id, start, end, name: '', kind: 'slice' })
  // The second slice was shortened by hand: it ends at 0.8, the next hit is at 1.
  const markers = [
    slice('a', 0, 0.5), slice('b', 0.5, 0.8), slice('c', 1, 1.5),
    { id: 'hand', start: 0, end: 1.5, name: 'take' },
    { id: 'point', start: 0.6, end: null, name: '' },
  ]
  assert.equal(markedSliceAt(markers, 0.6).id, 'b')
  assert.equal(markedSliceAt(markers, 0.5).id, 'b', 'a boundary belongs to the slice that starts there')
  assert.equal(markedSliceAt(markers, 0.9), null, 'in a gap the hits answer; a hand-made range is not a slice')
  assert.equal(markedSliceAt([], 0.6), null)
  // Lengthened past the next hit: Play ON that hit is the slice that starts there.
  const long = [slice('a', 0.5, 1.2), slice('b', 1.0, 2.0)]
  assert.equal(markedSliceAt(long, 1.0).id, 'b', 'the latest start wins, not the shortest')
  assert.equal(markedSliceAt(long, 0.7).id, 'a')
  const nav = readFileSync(
    new URL('../../src/composables/useTransientNav.js', import.meta.url), 'utf8')
  assert.match(nav, /m\.id === playedMarkerId/, 'a replay follows the same marker after its edge is dragged')
})

test('a slice whose start moved plays and steps as the slice it is now', async () => {
  const { sliceToPlay, neighbourSliceStart } = await import('../../src/audio/transientNav.js')
  const slice = (id, start, end) => ({ id, start, end, name: '', kind: 'slice' })
  const hits = [0.5, 1.0, 1.5]
  // Start dragged LATER: Next lands on the hit at 1.0, in the gap before it.
  const later = [slice('a', 0.5, 1.0), slice('b', 1.1, 1.5), slice('c', 1.5, 2)]
  assert.equal(sliceToPlay(later, hits, 1.0, 2).id, 'b')
  assert.deepEqual(sliceToPlay([], hits, 1.0, 2), { start: 1.0, end: 1.5 }, 'nothing marked: the hits')
  // Start dragged EARLIER: Next by hit would land on 1.0, inside the slice.
  const earlier = [slice('a', 0.5, 0.9), slice('b', 0.9, 1.5), slice('c', 1.5, 2)]
  assert.equal(neighbourSliceStart(earlier, 'b', 1), 1.5)
  assert.equal(neighbourSliceStart(earlier, 'b', -1), 0.5)
  assert.equal(neighbourSliceStart(earlier, 'c', 1), null, 'past the last slice the hits answer')
  assert.equal(neighbourSliceStart(earlier, 'gone', 1), null)
})

test('Play auditions the hits while the slices are out of date, and scans only when it must', () => {
  const nav = readFileSync(
    new URL('../../src/composables/useTransientNav.js', import.meta.url), 'utf8')
  assert.match(nav, /const useMarked = !slicerPreview\.stale/)
  assert.match(src, /slicerPreview\.stale = s === 'stale'/)
  const body = nav.slice(nav.indexOf('async function playSlice'))
  assert.ok(body.indexOf('markedSliceAt(') < body.indexOf('await ensureHits()'),
    'the marked slice is looked up before any scan')
  // A marker edit bumps the revision; the hits depend on the audio alone.
  assert.match(nav, /segments: state\.segments, settings: settingsKey\(\)/)
  assert.doesNotMatch(nav, /state\.revision/)
})
