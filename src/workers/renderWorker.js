// A plugin's worklet processors, run in a worker for a streamed apply
// (audio/workletHost.js, which installs the worklet globals before it loads
// the processors).
import { serveWorkletHost } from '../audio/workletHostServer.js'

serveWorkletHost(self, self)
