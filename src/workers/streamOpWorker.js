// A measurement or render that takes a region a window at a time, for one too
// long to hold in memory (audio/streamOps.js).
import { serveStreamOps } from '../audio/streamOps.js'

serveStreamOps(self)
