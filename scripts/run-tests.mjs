#!/usr/bin/env node
/**
 * Test entry point: `node --test` with the worker count set explicitly.
 *
 * Node defaults `--test-concurrency` to `availableParallelism() - 1`, which
 * deliberately leaves a core free for the parent process. That default is wrong
 * for this suite: the parent only collects TAP, while the workers are almost
 * pure CPU-bound DSP, so the idle core is simply lost. Measured on a 4-core
 * box, the whole suite runs 118 s at the default (3 workers) against 96 s at 4.
 *
 * ⚠ SLOWEST-FIRST FILE ORDERING WAS TRIED HERE AND IS NOT WORTH IT. It returned
 * ~1 s (95.8 s → 94.5 s) because the wall clock is set by the single longest
 * file rather than by packing, and it would have meant carrying a hand-kept
 * list of slow files that goes stale silently. Ordering is left to the glob.
 *
 * ⚠ TWO TIERS (test/slow.js). Plain `npm test` skips the tests marked `slow`
 * — 3 % of the tests, three quarters of the CPU — and reports them as skipped.
 * `npm run test:all` (`--all`) runs everything; run it before merging. Files
 * named on the command line always run whole, slow tests included.
 *
 * Extra arguments are passed through, so a single file still works, and so
 * does a Node option on the whole (fast) suite:
 *   node scripts/run-tests.mjs test/dsp/scheps.test.js
 *   npm test -- --test-reporter=dot
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'

// Files and options are told apart by the leading dash, so give an option its
// value with `=` (`--test-reporter=dot`, not `--test-reporter dot`): an option
// alone must neither drop the default glob nor switch the slow tier on.
const args = process.argv.slice(2).filter(a => a !== '--all')
const options = args.filter(a => a.startsWith('-'))
const files = args.filter(a => !a.startsWith('-'))
const targets = [...options, ...(files.length > 0 ? files : ['test/**/*.test.js'])]
const runSlow = process.argv.includes('--all') || files.length > 0 || process.env.TEST_ALL === '1'

const child = spawn(
  process.execPath,
  ['--test', `--test-concurrency=${Math.max(1, availableParallelism())}`, ...targets],
  { stdio: 'inherit', env: { ...process.env, TEST_ALL: runSlow ? '1' : '0' } },
)
const parentSignalHandlers = new Map()

function cleanupParentSignalHandlers() {
  for (const [signal, handler] of parentSignalHandlers) {
    process.removeListener(signal, handler)
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  const handler = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal)
      return
    }
    cleanupParentSignalHandlers()
    process.kill(process.pid, signal)
  }
  parentSignalHandlers.set(signal, handler)
  process.on(signal, handler)
}

child.on('error', (error) => {
  cleanupParentSignalHandlers()
  console.error('Failed to start test runner:', error)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  cleanupParentSignalHandlers()
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
