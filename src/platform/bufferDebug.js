/**
 * DEV BUILDS ONLY: a handle on the editor's buffer store for `npm run smoke`'s
 * cold-buffer pass (design: docs/disk-backed-audio.md). In normal use audio
 * leaves memory only once it runs short; this forces it. Loaded with a dynamic
 * import behind `import.meta.env.DEV` so none of it reaches a production bundle.
 */
export function installBufferDebug({ store, residency, allSegmentLists }) {
  const outOfMemory = () => store.ids().filter(id => store.meta(id)?.resident === false)
  /** Ids some timeline, undo step or clipboard plays whose audio is out of memory. */
  const coldInUse = () => {
    const ids = new Set()
    for (const list of allSegmentLists()) {
      for (const seg of list) if (seg.sourceBufferId && store.meta(seg.sourceBufferId)?.resident === false) ids.add(seg.sourceBufferId)
    }
    return [...ids]
  }
  window.__wavelyBuffers = {
    /**
     * Move every buffer the policy does not need in memory to disk.
     * @returns {Promise<{ evicted: string[], hot: string[], coldInUse: number }>}
     */
    async evictCold() {
      const before = new Set(outOfMemory())
      await residency.evictCold()
      if (store.stats.diskState === 'unavailable') throw new Error('no disk: OPFS or Web Locks unavailable here')
      return {
        evicted: outOfMemory().filter(id => !before.has(id)),
        hot: store.ids().filter(id => store.isHot(id)),
        coldInUse: coldInUse().length,
      }
    },
    /** Load these buffers (default: every one out of memory) back. */
    async load(ids = outOfMemory()) {
      await store.ensureResident(ids)
      return ids
    },
    coldInUse,
    stats: () => ({ ...store.stats }),
  }
}
