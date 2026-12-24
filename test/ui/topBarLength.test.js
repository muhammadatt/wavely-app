/**
 * The header's Length readout.
 *
 * ⚠ IT SHOWED THE SOURCE FILE, NOT THE TIMELINE (owner, December 2026).
 * `currentFile.duration` is the decoded import and never moves again, so
 * after deleting five seconds of silence the header still claimed the
 * original length. The Files panel already read the timeline; the two top
 * bars did not, and both had to change or the shells would disagree.
 *
 * Run with:  npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')

for (const [what, file] of [
  ['the desktop header', '../../src/components/TopBar.vue'],
  ['the phone header', '../../src/components/mobile/MobileTopBar.vue'],
]) {
  test(`${what} reads the timeline, not the imported file`, () => {
    const src = read(file)
    assert.match(src, /formatDuration\(totalDuration\.value\)/)
    assert.doesNotMatch(src, /formatDuration\(f\.duration\)/,
      'currentFile.duration never changes with an edit')
  })
}

test('every formatDuration caller is a LENGTH, so rounding suits them all', () => {
  // Positions have their own formatter (formatTimecode), where truncating is
  // right. If this ever fails, a position has started using the length one.
  for (const f of [
    '../../src/components/TopBar.vue',
    '../../src/components/mobile/MobileTopBar.vue',
    '../../src/components/FilesPanel.vue',
    '../../src/components/mobile/MobileFileSheet.vue',
  ]) {
    const src = read(f)
    for (const call of src.match(/formatDuration\([^)]*\)/g) ?? []) {
      assert.match(call, /totalDuration|getTimelineDuration/,
        `${f}: ${call} is not a timeline length`)
    }
  }
})
