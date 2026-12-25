/**
 * The slow tier. Pass `slow` as a test's options:
 *
 *   import { slow } from '../slow.js'
 *   test('renders ninety seconds through every chunked plugin', slow, () => { … })
 *
 * `npm test` SKIPS these (they are counted as skipped in the summary, never
 * silently dropped); `npm run test:all` runs everything, and so does
 * `node scripts/run-tests.mjs <file>` for the files it is given.
 *
 * Why a tier: measured in December 2026, 95 of 2 914 tests (3 %) took 76 % of
 * the suite's CPU — 22 CPU-minutes, 6.5 minutes of wall clock on four cores.
 * They are long renders (the chunk-stitch sweeps over 48–90 s of stereo, the
 * FET capture fitters, VoxPressor's whole-chain measurements) whose answers
 * change only when their own kernel or fitter does.
 *
 * ⚠ RUN `npm run test:all` BEFORE MERGING, and whenever a change touches a
 * kernel, a params module or a fitter script: the slow tests are the only
 * guard on chunk seams, preview/apply convergence and the fitted constants.
 *
 * Mark a test slow when it takes more than about 3 s alone. Prefer making it
 * cheaper first.
 */
export const RUN_SLOW = process.env.TEST_ALL === '1'

export const slow = RUN_SLOW ? {} : { skip: 'slow tier — npm run test:all' }
