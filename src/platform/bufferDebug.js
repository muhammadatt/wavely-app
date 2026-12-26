/**
 * DEV BUILDS ONLY: a handle on the editor's buffer store for `npm run smoke`'s
 * cold-buffer pass (design: docs/disk-backed-audio.md). In normal use audio
 * leaves memory only once it runs short; this forces it. Loaded with a dynamic
 * import behind `import.meta.env.DEV` so none of it reaches a production bundle.
 */
export function installBufferDebug({ store, residency, allSegmentLists, activeSegments = () => [], isStreamed = () => false }) {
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
     * `evicted` are the sources that had every chunk in memory and now do not;
     * `evictedBytes` counts every chunk that left (the active file keeps only
     * the chunks round its playhead and selection, so it is usually among them).
     * @returns {Promise<{ evicted: string[], evictedBytes: number, hot: string[], coldInUse: number }>}
     */
    async evictCold() {
      const before = new Set(outOfMemory())
      const bytesBefore = store.stats.residentBytes
      await residency.evictCold()
      if (store.stats.diskState === 'unavailable') throw new Error('no disk: OPFS or Web Locks unavailable here')
      return {
        evicted: outOfMemory().filter(id => !before.has(id)),
        evictedBytes: bytesBefore - store.stats.residentBytes,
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
    /** The sources the active file's timeline plays. */
    activeIds: () => [...new Set(activeSegments().map(seg => seg.sourceBufferId).filter(Boolean))],
    stats: () => ({ ...store.stats }),
    /** Whether a source was opened a chunk at a time (audio/import), and how much of it is in memory. */
    source: id => ({ streamed: isStreamed(id), ...store.meta(id) }),
  }
}
