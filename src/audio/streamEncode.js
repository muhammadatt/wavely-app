/**
 * `encodeAudio` for a file too long to hold in memory
 * (docs/disk-backed-audio-stage-2.md, step 7): the rendered samples arrive a
 * window at a time and the file's bytes leave the same way, to be written to
 * disk as they are made.
 *
 * `createStreamEncoder` resolves `{ push(channelData) → Uint8Array,
 * finish() → { bytes, header } }`. The bytes of every push and of finish, in
 * order, are the file; `header`, when there is one, is written over its first
 * bytes afterwards (FLAC's frame sizes and MP3's tag are known only at the
 * end). The result is `encodeAudio`'s file, byte for byte.
 *
 * Pure, as encodeAudio.js is: the encode worker and the tests both run it.
 */
import { createResampler, resampledLength } from './dsp/resample.js'
import { createWavEncoder } from './wavEncode.js'
import { createFlacEncoder } from './flacEncode.js'
import { createMp3Encoder } from './mp3Encode.js'
import { bitDepthById, FORMATS } from './saveFormat.js'

/**
 * @param {{ format: 'wav'|'flac'|'mp3', bitDepth: string, sampleRate: number, bitrate: number }} settings
 * @param {number} fromRate     the rate the windows arrive at
 * @param {number} channels
 * @param {number} totalFrames  how many frames will be pushed, at `fromRate`
 * @param {{ wasm?: string|URL|ArrayBuffer|Uint8Array }} [env]
 */
export async function createStreamEncoder(settings, fromRate, channels, totalFrames, { wasm } = {}) {
  const { format, sampleRate } = settings
  const resamplers = sampleRate !== fromRate
    ? Array.from({ length: channels }, () => createResampler(fromRate, sampleRate))
    : null
  const outFrames = resamplers ? resampledLength(totalFrames, fromRate, sampleRate) : totalFrames
  const join = (a, b) => {
    if (!a.length) return b
    if (!b.length) return a
    const out = new Uint8Array(a.length + b.length)
    out.set(a)
    out.set(b, a.length)
    return out
  }

  let encoder
  let lead = new Uint8Array(0)
  if (format === 'mp3') {
    encoder = await createMp3Encoder(sampleRate, channels, { bitrate: settings.bitrate, wasm })
  } else if (format === 'flac') {
    encoder = createFlacEncoder(sampleRate, channels, { bits: bitDepthById(settings.bitDepth).bits })
  } else {
    const depth = bitDepthById(settings.bitDepth)
    const wav = createWavEncoder(sampleRate, channels, outFrames, { bits: depth.bits, float: depth.float })
    lead = wav.header()
    encoder = { push: data => wav.push(data), finish: () => ({ bytes: new Uint8Array(0), header: null }) }
  }

  const encode = (data) => {
    const bytes = data[0].length ? encoder.push(data) : new Uint8Array(0)
    const out = join(lead, bytes)
    lead = new Uint8Array(0)
    return out
  }

  return {
    mime: FORMATS[format].mime,
    push(channelData) {
      return encode(resamplers ? channelData.map((ch, c) => resamplers[c].process(ch)) : channelData)
    },
    finish() {
      const rest = resamplers ? encode(resamplers.map(r => r.flush())) : new Uint8Array(0)
      const { bytes, header } = encoder.finish()
      return { bytes: join(join(lead, rest), bytes), header: header ?? null }
    },
  }
}

/**
 * The encode worker's streaming protocol (workers/encodeWorker.js; tests run
 * it in-process). A message with no `type` is the whole-file encode, handed
 * to `whole`.
 */
export function serveStreamEncoder(scope, env = {}, whole = null) {
  let encoder = null
  const fail = err => scope.postMessage({ type: 'error', name: err?.name, message: err?.message ?? String(err) })
  scope.onmessage = async (e) => {
    const msg = e.data
    if (!msg?.type) return whole?.(e)
    try {
      if (msg.type === 'open') {
        encoder = await createStreamEncoder(msg.settings, msg.fromRate, msg.channels, msg.totalFrames, env)
        scope.postMessage({ type: 'ready', mime: encoder.mime })
      } else if (msg.type === 'push') {
        const bytes = encoder.push(msg.channelData)
        scope.postMessage({ type: 'bytes', bytes }, [bytes.buffer])
      } else if (msg.type === 'finish') {
        const { bytes, header } = encoder.finish()
        scope.postMessage({ type: 'done', bytes, header }, [bytes.buffer])
      }
    } catch (err) {
      fail(err)
    }
  }
}
