/**
 * When cold audio leaves memory (design: docs/disk-backed-audio.md, section 5).
 *
 * The buffer store can write a buffer to disk and drop it from memory; this
 * decides WHEN, from two facts the editor supplies: which buffers are hot
 * (must stay in memory) and how many resident bytes the device should hold.
 *
 *   under half the budget   nothing happens: no disk, no worker, no files.
 *                           A session of a few short files never touches it.
 *   past half the budget    WRITE-BEHIND: cold buffers are copied to disk one
 *                           at a time, oldest first, and stay in memory.
 *   past the budget         cold buffers are evicted, least recently hot
 *                           first, until it fits. One already on disk is
 *                           dropped at once.
 *
 * Lazy on purpose (owner, December 2026): switching between two chapters on a
 * desktop with memory to spare stays instant, since nothing was evicted.
 *
 * The disk is opened on first need, never before. No framework import.
 */

/** Write-behind starts at this share of the resident budget. Reasoned, not measured. */
export const WRITE_BEHIND_SHARE = 0.5

/**
 * @param {object} options
 * @param {object} options.store            a buffer store (bufferStore.js)
 * @param {() => Iterable<string> | { sources: Iterable<string>, chunks?: Map<string, Iterable<number>> }} options.hotIds
 *   what must stay in memory now: whole sources, and with `chunks` single
 *   chunks of others (source id → chunk numbers; a source store only)
 * @param {number} options.budgetBytes      resident bytes to stay under
 * @param {() => Promise<object|null>} [options.openDisk]  opens the store's disk; null when there is none
 * @param {(fn: () => void) => void} [options.defer]  runs `fn` soon, off the caller's stack
 * @param {(state: 'full'|'failed') => void} [options.onDiskTrouble]  called once when writes stop
 */
export function createResidency({
  store, hotIds, budgetBytes, openDisk = async () => null,
  defer = fn => setTimeout(fn, 0), onDiskTrouble = () => {},
}) {
  let budget = budgetBytes
  let diskAsked = false
  let scheduled = false
  let running = null
  let again = false
  // Whether the next pass must evict everything cold (see `run`).
  let forceNext = false
  let troubleTold = false
  store.setBudget(budget)

  /** Tell the store what is hot. Synchronous: call it the moment the answer changes. */
  function syncHot() {
    const answer = hotIds()
    const whole = answer && !answer[Symbol.iterator] ? answer.sources : answer
    const hot = new Set(whole)
    store.setHot(hot, answer?.chunks ?? null)
    return hot
  }

  async function ensureDisk() {
    if (store.stats.diskState !== 'unavailable') return true
    if (diskAsked) return false
    diskAsked = true
    let disk = null
    try { disk = await openDisk() } catch (err) { console.warn('Audio disk cache unavailable:', err) }
    // Attached meanwhile by someone else (a test, the dev hook).
    if (store.stats.diskState !== 'unavailable') return true
    if (!disk) return false
    store.attachDisk(disk)
    return true
  }

  function noteTrouble() {
    const state = store.stats.diskState
    if (troubleTold || (state !== 'full' && state !== 'failed')) return
    troubleTold = true
    onDiskTrouble(state)
  }

  async function pass({ force = false } = {}) {
    syncHot()
    if (!Number.isFinite(budget) && !force) return
    if (!force && store.stats.residentBytes <= budget * WRITE_BEHIND_SHARE) return
    if (!(await ensureDisk())) return

    // Write-behind, one buffer at a time. What is cold is asked again before
    // each write: the user may have switched to that file meanwhile.
    for (;;) {
      if (store.stats.diskState !== 'ok') break
      const next = store.ids()
        .map(id => store.meta(id))
        // Not wholly on disk means some chunk in memory has no copy yet (a
        // source's chunks leave memory one by one, each only once written).
        // A source with only some chunks hot (the active file's windows) is
        // written whole: its other chunks are what leaves next, and a pinned
        // chunk (one that is playing) is copied like any other.
        .find(m => m && !m.onDisk && !m.hot && !m.lost)
      if (!next) break
      if (!(await store.persist([next.id]))) break
    }
    noteTrouble()

    if (force) await store.evict(store.ids().filter(id => !store.isHot(id)))
    else await store.trim()
    noteTrouble()
  }

  /**
   * Run a pass now (after any pass already running). Resolves when it is done.
   *
   * ⚠ A FORCED REQUEST THAT ARRIVES MID-PASS MUST STAY FORCED. The pass that
   * follows is run with what was asked for WHILE the first one ran, never with
   * the first caller's options: the import check's `evictCold` usually lands
   * during a write-behind pass (opening a file is what starts one), and a
   * follow-up that forgot `force` resolved with every cold buffer still in
   * memory. Nor does a plain `refresh` behind a forced pass force a second one.
   */
  function run({ force = false } = {}) {
    if (running) {
      again = true
      forceNext ||= force
      return running
    }
    forceNext = force
    running = (async () => {
      do {
        again = false
        const forced = forceNext
        forceNext = false
        try { await pass({ force: forced }) } catch (err) { console.warn('Audio disk cache pass failed:', err) }
      } while (again)
    })().finally(() => { running = null })
    return running
  }

  return {
    syncHot,
    run,
    /** Something changed (a file opened, an edit, a switch): run a pass soon. */
    refresh() {
      if (scheduled) return
      scheduled = true
      defer(() => {
        scheduled = false
        run()
      })
    },
    /** Open the disk now, whatever the budget (a streamed import writes to it). Resolves whether there is one. */
    ensureDisk,
    /** Evict everything cold whatever the budget: the import check's `freeMemory`, tests and the dev hook. */
    evictCold: () => run({ force: true }),
    /** Resolves when no pass is running or scheduled to follow one. */
    settled: async () => { while (running) await running },
    setBudget(bytes) {
      budget = bytes
      store.setBudget(bytes)
    },
    get budgetBytes() { return budget },
  }
}
