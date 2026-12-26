/**
 * DEV BUILDS ONLY: a handle on the editor's buffer store for `npm run smoke`'s
 * cold-buffer pass (design: docs/disk-backed-audio.md, step 3). The editor
 * attaches no disk by itself yet, so this is the only way audio leaves memory
 * in the running app. Loaded with a dynamic import behind `import.meta.env.DEV`
 * so none of it reaches a production bundle.
 */
import { openSpillStore } from './spillStore.js'
import { evictedBufferIds } from '../audio/segmentBuffers.js'

export function installBufferDebug({ store, hotBufferIds, allSegmentLists }) {
  let attached = false
  window.__wavelyBuffers = {
    /**
     * Move every buffer the policy does not need in memory to disk.
     * @returns {Promise<{ evicted: string[], hot: string[], placeholders: number }>}
     */
    async evictCold() {
      if (!attached) {
        const disk = await openSpillStore({ sessionId: crypto.randomUUID() })
        if (!disk) throw new Error('no disk: OPFS or Web Locks unavailable here')
        store.attachDisk(disk)
        attached = true
      }
      const hot = hotBufferIds()
      store.setHot(hot)
      const cold = store.ids().filter(id => !hot.has(id))
      await store.persist(cold)
      const evicted = await store.evict(cold)
      return { evicted, hot: [...hot], placeholders: evictedBufferIds(allSegmentLists()).size }
    },
    /** Load these buffers (default: every one out of memory) back. */
    async load(ids = [...evictedBufferIds(allSegmentLists())]) {
      await store.ensureResident(ids)
      return ids
    },
    /** Ids of buffers some segment holds only a placeholder for. */
    placeholders: () => [...evictedBufferIds(allSegmentLists())],
    stats: () => ({ ...store.stats }),
  }
}
