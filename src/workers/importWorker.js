/** Streamed import, off the main thread: see audio/import/importServer.js. */
import { serveImport } from '../audio/import/importServer.js'

serveImport(self, {
  // Workers of this worker's: the resampling is shared out among them.
  createResampleWorker: () => new Worker(new URL('./resampleWorker.js', import.meta.url), { type: 'module' }),
})
