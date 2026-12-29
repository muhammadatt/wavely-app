/**
 * Where a long parallel render's time went, as one console line.
 *
 * A chunked render is workers computing, the main thread reading each chunk's
 * input from disk, and the main thread writing each result back. When an
 * apply is slower than its cores should allow, this says which of the three
 * it was: workers busy well under 100 % means they waited on the reads, the
 * writes or each other.
 *
 * Only the streamed parallel passes report (regions too long to hold), so a
 * line appears a few times per long apply and never for a short one.
 */
export function applyTimer(label, { seconds, workers, chunks }) {
  const t0 = performance.now()
  let readMs = 0
  let busyMs = 0
  let writeMs = 0
  const timed = (add) => async (promise) => {
    const at = performance.now()
    try { return await promise } finally { add(performance.now() - at) }
  }
  return {
    /** Await a chunk's read / its worker's answer / its write through these. */
    read: timed((ms) => { readMs += ms }),
    busy: timed((ms) => { busyMs += ms }),
    write: timed((ms) => { writeMs += ms }),
    done() {
      const wall = performance.now() - t0
      const s = ms => `${(ms / 1000).toFixed(1)} s`
      console.info(
        `[apply] ${label}: ${(seconds / 60).toFixed(1)} min of audio in ${s(wall)} (${(seconds * 1000 / wall).toFixed(0)}× realtime) · `
        + `${workers} workers of ${globalThis.navigator?.hardwareConcurrency ?? '?'} cores, ${chunks} chunks · `
        + `workers busy ${(100 * busyMs / (wall * workers)).toFixed(0)} % · reading ${s(readMs)} · writing ${s(writeMs)} (summed)`,
      )
    },
  }
}
