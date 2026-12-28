/**
 * MP3 and M4A / AAC decoded through WebCodecs, a packet at a time
 * (docs/disk-backed-audio-stage-2.md, 4.6): the demuxers hand over packets
 * read in slices, an AudioDecoder turns them into samples, and the encoder's
 * delay and padding are trimmed as decodeAudioData trims them.
 *
 * Where the browser has no AudioDecoder, or it does not take the codec,
 * `openCoded` throws UnsupportedStreamError and the caller decodes the old way.
 */
import { UnsupportedStreamError } from './byteReader.js'
import { openMp3 } from './mp3Demux.js'
import { openMp4 } from './mp4Demux.js'

/** Packets handed to the decoder and not yet decoded, at most. */
const QUEUE_MAX = 24

/**
 * @param {object} reader
 * @param {'mp3'|'mp4'} kind
 * @param {{ Decoder?: typeof AudioDecoder, Chunk?: typeof EncodedAudioChunk }} [env]
 */
export async function openCoded(reader, kind, { Decoder = globalThis.AudioDecoder, Chunk = globalThis.EncodedAudioChunk } = {}) {
  if (typeof Decoder !== 'function' || typeof Chunk !== 'function') throw new UnsupportedStreamError('this browser has no AudioDecoder')
  const demux = kind === 'mp3' ? await openMp3(reader) : await openMp4(reader)
  const config = { codec: demux.codec, sampleRate: demux.sampleRate, numberOfChannels: demux.channels }
  if (demux.description) config.description = demux.description
  let supported = false
  try { supported = (await Decoder.isConfigSupported(config)).supported } catch { /* not supported */ }
  if (!supported) throw new UnsupportedStreamError(`this browser does not decode ${demux.codec}`)

  // The first decoded frame says what really comes out: HE-AAC plays at twice
  // the rate its header names, and a mono file may decode as two channels.
  // So the stream's rate and channels are known only once decoding starts.
  const blocks = decodeBlocks(demux, config, Decoder, Chunk)
  const first = await blocks.next()
  if (first.done) throw new UnsupportedStreamError('the decoder produced no audio')
  const { sampleRate } = first.value
  const channels = first.value.data.length
  const scale = kind === 'mp4' ? sampleRate / demux.timescale : sampleRate / demux.sampleRate

  return {
    sampleRate,
    channels,
    frames: demux.frames === null ? null : Math.round(demux.frames * scale),
    estimatedFrames: Math.round(demux.estimatedFrames * scale),
    bytes: reader.size,
    async* blocks() {
      const skip = Math.round(demux.skip * scale)
      const total = demux.frames === null ? Infinity : Math.round(demux.frames * scale)
      let seen = 0 // decoded frames so far, before trimming
      let made = 0
      let next = first
      try {
        for (; !next.done; next = await blocks.next()) {
          const { data } = next.value
          if (next.value.sampleRate !== sampleRate || data.length !== channels) throw new Error('the audio format changes part way through the file')
          const n = data[0].length
          const from = Math.max(0, skip - seen)
          const to = Math.min(n, from + (total - made))
          seen += n
          if (to > from) {
            made += to - from
            yield from === 0 && to === n ? data : data.map(d => d.subarray(from, to))
          }
          if (made >= total) break
        }
      } finally {
        await blocks.return()
      }
    },
    progress: (framesDone, position) => (position ? position / reader.size : 0),
  }
}

/** Packets in, `{ sampleRate, data: Float32Array[] }` out, never more than QUEUE_MAX packets ahead. */
async function* decodeBlocks(demux, config, Decoder, Chunk) {
  const ready = []
  let failure = null
  let wake = null
  const nudge = () => { const w = wake; wake = null; w?.() }
  const decoder = new Decoder({
    output: (audio) => { ready.push(audio); nudge() },
    error: (err) => { failure = err; nudge() },
  })
  decoder.configure(config)
  decoder.ondequeue = nudge

  function* drain() {
    while (ready.length) {
      const audio = ready.shift()
      const data = []
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const plane = new Float32Array(audio.numberOfFrames)
        audio.copyTo(plane, { planeIndex: c, format: 'f32-planar' })
        data.push(plane)
      }
      const out = { sampleRate: audio.sampleRate, data }
      audio.close()
      if (data.length && data[0].length) yield out
    }
  }

  try {
    for await (const packet of demux.packets()) {
      if (failure) throw failure
      decoder.decode(new Chunk({ type: 'key', timestamp: packet.timestamp, data: packet.data }))
      while (decoder.decodeQueueSize > QUEUE_MAX && !failure) await new Promise((resolve) => { wake = resolve })
      yield* drain()
    }
    if (failure) throw failure
    await decoder.flush()
    if (failure) throw failure
    yield* drain()
  } finally {
    for (const audio of ready) audio.close()
    ready.length = 0
    if (decoder.state !== 'closed') decoder.close()
  }
}
