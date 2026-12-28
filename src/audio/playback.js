import { sourceInfo } from './sources.js'
import { createPlaybackScheduler } from './playbackScheduler.js'
import { getEffectChain, getEffectChainIfExists } from './effectChain.js'
import { setPlaybackAudioSession } from '../platform/audioSession.js'

/**
 * The editor's transport: one file played into the effect chain.
 *
 * WHAT is scheduled and WHEN is the rolling scheduler's (playbackScheduler.js):
 * source nodes a few seconds ahead of the audio clock, loop repeats booked at
 * the exact frame a pass ends, a stall when audio is not in memory in time.
 * This module owns what belongs to the editor around it: the effect chain the
 * nodes play into and its latency (the playhead is drawn where the audio is
 * HEARD), the silence that keeps the chain fed, the animation frame that
 * reports the playhead, and the audio session.
 *
 * Looping is scheduled against the audio clock, not driven from the animation
 * frame. The obvious implementation — notice in `tick()` that the end has gone
 * by, then start a fresh playback from `audioContext.currentTime` — cannot be
 * gapless, and the gap is not small: the frame that notices fires up to one
 * refresh interval *after* the end (~16.7 ms at 60 Hz, more under load), and the
 * nodes it then starts at `currentTime` only begin at the next render quantum on
 * top of that. Every loop pass therefore inserted a variable ~10–20 ms of
 * silence at the seam, which on a short region is a click and on a phrase is an
 * audible stumble.
 *
 * Instead the next pass is scheduled ahead of the boundary, at the exact context
 * time the current pass ends. The animation frame is left doing what it is
 * actually good for — moving the playhead — and never decides when audio
 * starts. The seam is then sample-accurate by construction, and the test suite
 * asserts it (`test/ui/playbackLoop.test.js`) rather than leaving it to the ear.
 */

let scheduler = null
let currentContext = null
let animationFrameId = null

// Silence fed into the chain for as long as the transport runs (see
// startSilenceFeed), and where the playhead and the transport stood when the
// transport last stopped (see transportPositionFor).
let silenceFeed = null
let lastReported = null  // { heard, transport } of the last frame
let stopRecord = null    // lastReported, kept once the transport has stopped

/**
 * Effects carrying a pre-rendered envelope schedule it against the same clock
 * as the source nodes. They are given the timeline position rather than a
 * sample counter, so a seek is just a different `startTime` — nothing has to
 * track how many quanta have gone by.
 */
function scheduleTransport(at, from) {
  const chain = getEffectChainIfExists()
  if (!chain) return
  for (const entry of chain.effects) {
    if (entry.enabled) entry.nodes?.startTransport?.(at, from)
  }
}

/**
 * Start playback from a given position.
 * @param {Array} segments - Timeline segments
 * @param {number} startTime - Position in seconds to start from
 * @param {AudioContext} audioContext
 * @param {Function} onTimeUpdate - Called each frame with current time
 * @param {Function} onEnd - Called when playback reaches end (never while looping)
 * @param {number|null} [endTime=null] - Position in seconds to stop at; null = play to end
 * @param {{ loop?: boolean, loopStart?: number|null, onWaiting?: Function, onError?: Function }} [options]
 *   `loopStart` is where a repeat begins, defaulting to `startTime`.
 *   `onWaiting(true)`: playback is holding for audio that is not in memory yet
 *   (a Play from cold audio, or an underrun); `onWaiting(false)`: it resumed.
 *   `onError(err)`: audio it needed could not be loaded; playback has stopped
 *   and `onEnd` follows.
 */
export function startPlayback(
  segments, startTime, audioContext, onTimeUpdate, onEnd, endTime = null, options = {},
) {
  stopPlayback()
  // Sound is starting: claim the playback audio session now, so an iPhone on
  // silent still plays. Not at context creation, which also happens on import.
  setPlaybackAudioSession()

  const now = audioContext.currentTime
  currentContext = audioContext

  const mine = createPlaybackScheduler({
    context: audioContext,
    // ⚠ ALWAYS THROUGH THE CHAIN, CREATING IT IF NEED BE. Sources used to go
    // straight to the destination when no chain existed yet, and a node keeps
    // the connection it was started with — so the first plugin opened while
    // audio played (which is what creates the chain) never heard that pass,
    // and only came alive once the transport was restarted. An empty chain is
    // two gain nodes in series, input → output.
    output: () => getEffectChain(audioContext).getInputNode(),
    onTransport: scheduleTransport,
    onWaiting: waiting => options.onWaiting?.(waiting),
    onError: (err) => {
      // The scheduler has stopped itself; take the rest of the transport down.
      if (scheduler !== mine) return
      stopPlayback()
      options.onError?.(err)
      if (onEnd) onEnd()
    },
  })
  scheduler = mine
  scheduler.start(segments, startTime, endTime, { loop: options.loop, loopStart: options.loopStart })
  // A source the store does not know stops the scheduler at once (onError).
  if (scheduler !== mine) return

  startSilenceFeed(audioContext, segments, now)
  muteStaleTail(audioContext, now)
  stopRecord = null
  lastReported = { heard: startTime, transport: startTime }

  function report(heard, transport) {
    lastReported = { heard, transport }
    onTimeUpdate(heard)
  }

  // Animation loop: the playhead, and a pump of the scheduler (which also
  // pumps itself on a timer and when a chunk arrives, for a hidden tab).
  function tick() {
    const now = audioContext.currentTime
    mine.pump(now)
    if (scheduler !== mine) return

    const lag = heardLagSeconds(audioContext)

    if (mine.ended(now)) {
      // The sources have run out, but the chain's latency is still playing
      // their tail: hold the transport until that has been heard too.
      if (now < mine.passEndsAt + lag) {
        report(mine.positionAt(now, lag), mine.positionAt(now, 0))
        animationFrameId = requestAnimationFrame(tick)
        return
      }
      const end = mine.passEnd
      report(end, end)
      stopPlayback()
      if (onEnd) onEnd()
      return
    }

    report(mine.positionAt(now, lag), mine.positionAt(now, 0))
    animationFrameId = requestAnimationFrame(tick)
  }

  animationFrameId = requestAnimationFrame(tick)
}

/**
 * Turn looping on or off without interrupting what is already sounding — the
 * loop button is live during playback.
 */
export function setPlaybackLoop(enabled, loopStart = null) {
  scheduler?.setLoop(enabled, loopStart)
}

/**
 * Move the region being played (and looped) while it is sounding: see
 * `setRegion` in playbackScheduler.js for the three cases.
 */
export function setPlaybackRegion(regionStart, regionEnd) {
  scheduler?.setRegion(regionStart, regionEnd)
}

/**
 * Stop all active playback.
 */
export function stopPlayback() {
  if (animationFrameId) {
    cancelAnimationFrame(animationFrameId)
    animationFrameId = null
  }

  // Envelope modulators are scheduled sources like any other, so they have to
  // be torn down with the segments — otherwise a stopped transport keeps
  // driving gain from a buffer that no longer lines up with anything.
  const transportChain = getEffectChainIfExists()
  if (transportChain) {
    for (const entry of transportChain.effects) entry.nodes?.stopTransport?.()
  }

  const stopping = scheduler
  scheduler = null
  stopping?.stop()
  if (silenceFeed) {
    try {
      silenceFeed.source.stop()
    } catch {
      // Already stopped.
    }
    silenceFeed.source.disconnect()
    silenceFeed.gain.disconnect()
    silenceFeed = null
  }
  if (lastReported) stopRecord = lastReported
  // Lift a stale-tail mute still pending from muteStaleTail: nothing comes out
  // of a stopped chain, and the next Play schedules its own.
  const outGain = transportChain?.getOutputNode()?.gain
  if (outGain?.cancelScheduledValues && transportChain.audioContext) {
    const t = transportChain.audioContext.currentTime
    outGain.cancelScheduledValues(t)
    outGain.setValueAtTime(1, t)
  }
  lastReported = null
  currentContext = null
}

/**
 * Get the current playback time.
 */
export function getCurrentPlaybackTime(audioContext) {
  if (!audioContext || !scheduler?.running) return null
  return scheduler.positionAt(audioContext.currentTime, heardLagSeconds(audioContext))
}

/** Whether playback is holding for audio that is not in memory yet. */
export function isPlaybackWaiting() {
  return !!scheduler?.waiting
}

/**
 * How far what is HEARD lags what the transport feeds the chain: the live
 * effects' latency (De-Esser NATURAL 200 ms, Reso Tame, the denoiser…). The
 * sources are scheduled on the transport's clock; the playhead is drawn on the
 * heard one, or it runs ahead of the audio by this much.
 */
function heardLagSeconds(audioContext) {
  const chain = getEffectChainIfExists()
  if (!chain || chain.audioContext !== audioContext) return 0
  return chain.getLatencySeconds()
}

/**
 * Where the TRANSPORT is — the timeline position the effects are being fed —
 * for a reader holding the playhead `heard`. While playing it is the transport
 * itself (the scheduler's position with no lag: across a loop seam or while the latency
 * fills at the start, the playhead plus the latency is NOT it). Stopped, it is
 * where the transport stood when it stopped, as long as the playhead is still
 * where it was left; once the playhead has been moved, the playhead itself.
 *
 * The activity scopes read the timeline around this, so their waveform lines
 * up with their rings, which recorded what the effect was fed.
 */
export function transportPositionFor(heard) {
  if (currentContext && scheduler?.running) return scheduler.positionAt(currentContext.currentTime, 0)
  if (stopRecord && Math.abs(stopRecord.heard - heard) < 1e-9) return stopRecord.transport
  return heard
}

/**
 * Keep the chain's input live while the transport runs. Every effect worklet
 * stops advancing when its input goes quiet (no source playing: a gap between
 * segments, the end of the file), so its delay line would hold the last
 * `latency` of audio instead of playing it out — the tail the transport waits
 * for at the end would never be heard, and would come out at the start of the
 * next Play. A ConstantSourceNode at 0 keeps them fed with silence. It goes
 * through a gain at the timeline's channel count, so the effects never see
 * their channel count drop to mono in a gap.
 */
function startSilenceFeed(audioContext, segments, at) {
  if (typeof audioContext.createConstantSource !== 'function') return
  let channels = 1
  for (const seg of segments) {
    channels = Math.max(channels, sourceInfo(seg.sourceBufferId)?.channels ?? 1)
  }
  const source = audioContext.createConstantSource()
  source.offset.value = 0
  const gain = audioContext.createGain()
  gain.channelCount = channels
  gain.channelCountMode = 'explicit'
  source.connect(gain)
  gain.connect(getEffectChain(audioContext).getInputNode())
  source.start(at)
  silenceFeed = { source, gain }
}

/**
 * Mute what comes out of the chain for its latency after a Play. A transport
 * stopped mid-way leaves each effect's delay line holding the audio that was
 * still in flight (the silence feed stops with it), and the next Play would
 * hear that first. Everything out of the chain before `latency` has elapsed
 * predates this Play, so it is silenced; a 3 ms ramp then lets the new audio in.
 */
function muteStaleTail(audioContext, at) {
  const chain = getEffectChainIfExists()
  const gain = chain?.getOutputNode()?.gain
  if (!gain?.setValueAtTime) return
  const lag = heardLagSeconds(audioContext)
  gain.cancelScheduledValues(at)
  if (lag <= 0) {
    gain.setValueAtTime(1, at)
    return
  }
  gain.setValueAtTime(0, at)
  gain.setValueAtTime(0, at + lag)
  gain.linearRampToValueAtTime(1, at + lag + 0.003)
}
