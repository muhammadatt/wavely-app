/** Streamed import, off the main thread: see audio/import/importServer.js. */
import { serveImport } from '../audio/import/importServer.js'

serveImport(self, {
  // A worker of this worker's: half the channels are resampled there.
  createResampleWorker: () => new Worker(new URL('./resampleWorker.js', import.meta.url), { type: 'module' }),
})
