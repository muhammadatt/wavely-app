/**
 * DEV BUILDS ONLY: a handle on the editor's buffer store for `npm run smoke`'s
 * cold-buffer pass (design: docs/disk-backed-audio.md). In normal use audio
 * leaves memory only once it runs short; this forces it. Loaded with a dynamic
 * import behind `import.meta.env.DEV` so none of it reaches a production bundle.
 */
import { evictedBufferIds } from '../audio/segmentBuffers.js'

export function installBufferDebug({ store, residency, allSegmentLists }) {
  const outOfMemory = () => store.ids().filter(id => store.meta(id)?.resident === false)
  window.__wavelyBuffers = {
    /**
     * Move every buffer the policy does not need in memory to disk.
     * @returns {Promise<{ evicted: string[], hot: string[], placeholders: number }>}
     */
    async evictCold() {
      const before = new Set(outOfMemory())
      await residency.evictCold()
      if (store.stats.diskState === 'unavailable') throw new Error('no disk: OPFS or Web Locks unavailable here')
      return {
        evicted: outOfMemory().filter(id => !before.has(id)),
        hot: store.ids().filter(id => store.isHot(id)),
        placeholders: evictedBufferIds(allSegmentLists()).size,
      }
    },
    /** Load these buffers (default: every one out of memory) back. */
    async load(ids = outOfMemory()) {
      await store.ensureResident(ids)
      return ids
    },
    /** Ids of buffers some segment holds only a placeholder for. */
    placeholders: () => [...evictedBufferIds(allSegmentLists())],
    stats: () => ({ ...store.stats }),
  }
}
