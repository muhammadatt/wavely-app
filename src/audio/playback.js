import { getSegmentDuration } from './operations.js'
import { isSilence, sourceBuffer, sourceInfo } from './sources.js'
import { getEffectChain, getEffectChainIfExists } from './effectChain.js'
import { setPlaybackAudioSession } from '../platform/audioSession.js'

/**
 * Playback engine using Web Audio API.
 * Schedules AudioBufferSourceNodes for each segment.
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

// How far ahead of the loop seam the next pass is scheduled. Long enough to
// absorb a badly delayed animation frame, short enough that a loop toggled off
// mid-pass rarely has to cancel anything already scheduled.
const LOOP_LOOKAHEAD_SEC = 0.15

// Effects carrying a pre-rendered envelope are re-anchored on a shorter lead.
// Re-anchoring is destructive — it stops the pass that is still sounding at the
// boundary and points the effect's meter at the new pass — so the window where
// the meter reads the pass that has not started yet is kept to under two
// animation frames.
const TRANSPORT_LOOKAHEAD_SEC = 0.06

// { node, endsAt, pass } — endsAt is context time, used to drop finished nodes
// as loop passes accumulate; `pass` identifies which loop pass scheduled the
// node, so a pass scheduled into the lookahead window can be cancelled exactly.
let activeNodes = []
let playbackStartTime = 0   // context time at which the current pass began
let playbackOffset = 0      // timeline position at which the current pass began
let animationFrameId = null

// ⚠ A piece is scheduled this fraction of a sample SHORT. Pieces that meet
// exactly on a sample made Chrome drop or double one there about every other
// join, by which way the seconds rounded: a click no edit put there. Measured
// against the source over 15 joins: 7 wrong samples without it, none with.
const SEAM_GUARD_SAMPLES = 1e-4

// Loop bookkeeping. `loopFrom` is the timeline position each *repeat* starts
// from, which is not necessarily where the first pass started: playing a whole
// file from the middle loops back to zero, not back to the middle.
let loopEnabled = false
let loopFrom = 0
let passEnd = 0             // timeline position where every pass ends
let passEndsAt = 0          // context time of the current pass's end
let segmentsScheduled = false
let transportScheduled = false
let currentSegments = null
let currentContext = null
let passIndex = 0

// The passes still being HEARD: { at, from, until } — the context time a pass
// began, the timeline position it began at, and the context time its audio
// stopped (the current pass's `until` follows `passEndsAt`). The chain's
// latency puts what is heard behind the transport, possibly by more than one
// short loop, and a pass can be cut mid-way (restartPassAt), so the playhead
// is mapped through this record rather than through the current pass alone.
let passes = []
// How long a pass is kept after it ended: comfortably past any chain latency.
const PASS_HISTORY_SEC = 5
const PASS_HISTORY_MAX = 512

// Silence fed into the chain for as long as the transport runs (see
// startSilenceFeed), and where the playhead and the transport stood when the
// transport last stopped (see transportPositionFor).
let silenceFeed = null
let lastReported = null  // { heard, transport } of the last frame
let stopRecord = null    // lastReported, kept once the transport has stopped

function beginPass(at, from) {
  passes.push({ at, from, until: passEndsAt })
  if (passes.length > PASS_HISTORY_MAX) passes.splice(0, passes.length - PASS_HISTORY_MAX)
}

function currentPass() {
  return passes[passes.length - 1]
}

/** Forget passes that ended long enough ago that nothing still sounds from them. */
function prunePasses(now) {
  while (passes.length > 1 && passes[0].until < now - PASS_HISTORY_SEC) passes.shift()
}

/**
 * Schedule every audible segment of [from, to] to sound at context time `at`.
 * Returns nothing; nodes are pushed onto `activeNodes` with the context time
 * they finish, so finished ones can be dropped as passes accumulate.
 */
function scheduleSegments(segments, from, to, at, audioContext, pass) {
  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segEnd = seg.outputStart + dur

    // Skip segments entirely before the start or at/beyond the end
    if (segEnd <= from) continue
    if (seg.outputStart >= to) continue

    if (isSilence(seg)) {
      // Silence segment — don't schedule any node
      continue
    }

    const buffer = sourceBuffer(seg.sourceBufferId)
    const node = audioContext.createBufferSource()
    node.buffer = buffer
    // ⚠ ALWAYS THROUGH THE CHAIN, CREATING IT IF NEED BE. Sources used to go
    // straight to the destination when no chain existed yet, and a node keeps
    // the connection it was started with — so the first plugin opened while
    // audio played (which is what creates the chain) never heard that pass,
    // and only came alive once the transport was restarted. An empty chain is
    // two gain nodes in series, input → output.
    node.connect(getEffectChain(audioContext).getInputNode())

    const scheduleAt = at + Math.max(0, seg.outputStart - from)
    // Starting in the middle of a segment reads into it by the same amount.
    const offset = seg.sourceStart + Math.max(0, from - seg.outputStart)
    // Clamp so this node plays neither before `from` nor past `to`.
    const playLen = Math.min(segEnd, to) - Math.max(seg.outputStart, from)
    // A sliver shorter than the seam guard (a float's worth of audio left
    // before `to`) has nothing to play, and a negative duration throws.
    const nodeLen = playLen - SEAM_GUARD_SAMPLES / buffer.sampleRate
    if (nodeLen <= 0) continue

    // Disconnect on end rather than only when the tracking array is pruned:
    // a pass cancelled by setPlaybackLoop is stopped at a *future* time, so
    // there is no moment at which the caller can safely disconnect it, and the
    // pruning paths would otherwise drop the reference while the node is still
    // wired into the graph.
    node.onended = () => {
      try {
        node.disconnect()
      } catch {
        // Already disconnected.
      }
    }

    node.start(scheduleAt, offset, nodeLen)
    activeNodes.push({ node, endsAt: scheduleAt + playLen, pass })
  }
}

/**
 * Effects carrying a pre-rendered envelope schedule it against the same clock
 * as the segments above. They are given the timeline position rather than a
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

function dropFinishedNodes(now) {
  if (activeNodes.length === 0) return
  activeNodes = activeNodes.filter(entry => {
    if (entry.endsAt > now) return true
    try {
      entry.node.disconnect()
    } catch {
      // Already gone.
    }
    return false
  })
}

/**
 * Stop every node matching `pred` at context time `at`, and pull its tracked
 * end back to match. The nodes stay tracked: they are still connected until
 * they actually stop, so dropping them here would leave the graph holding nodes
 * nothing has a reference to. Their `onended` frees them.
 */
function stopNodesAt(at, pred) {
  for (const entry of activeNodes) {
    if (!pred(entry)) continue
    if (entry.endsAt <= at) continue
    try {
      entry.node.stop(at)
    } catch {
      // Already stopped.
    }
    entry.endsAt = at
  }
}

/**
 * Undo a repeat already booked into the lookahead window. Stopping it at the
 * seam — its own start time — leaves the pass that is sounding untouched.
 */
function cancelScheduledPass() {
  if (segmentsScheduled) stopNodesAt(passEndsAt, entry => entry.pass > passIndex)
  segmentsScheduled = false
  transportScheduled = false
}

/**
 * Start of a fresh pass at context time `at`, cutting off whatever is sounding.
 * Used when the play position ends up outside the region — the only case where
 * a jump is the right answer, since there is no longer anything to play out.
 */
function restartPassAt(at) {
  stopNodesAt(at, () => true)
  // The pass being cut stops sounding here, wherever it had got to.
  const cut = currentPass()
  if (cut) cut.until = Math.min(cut.until, at)
  passIndex += 1
  playbackStartTime = at
  playbackOffset = loopFrom
  passEndsAt = at + (passEnd - loopFrom)
  beginPass(at, loopFrom)
  segmentsScheduled = false
  transportScheduled = false
  scheduleSegments(currentSegments, loopFrom, passEnd, at, currentContext, passIndex)
  scheduleTransport(at, loopFrom)
}

/**
 * Start playback from a given position.
 * @param {Array} segments - Timeline segments
 * @param {number} startTime - Position in seconds to start from
 * @param {AudioContext} audioContext
 * @param {Function} onTimeUpdate - Called each frame with current time
 * @param {Function} onEnd - Called when playback reaches end (never while looping)
 * @param {number|null} [endTime=null] - Position in seconds to stop at; null = play to end
 * @param {{ loop?: boolean, loopStart?: number|null }} [options] - `loopStart`
 *   is where a repeat begins, defaulting to `startTime`.
 */
export function startPlayback(
  segments, startTime, audioContext, onTimeUpdate, onEnd, endTime = null, options = {},
) {
  stopPlayback()
  // Sound is starting: claim the playback audio session now, so an iPhone on
  // silent still plays. Not at context creation, which also happens on import.
  setPlaybackAudioSession()

  const now = audioContext.currentTime
  playbackStartTime = now
  playbackOffset = startTime
  currentSegments = segments
  currentContext = audioContext

  let totalDuration = 0
  for (const seg of segments) {
    totalDuration += getSegmentDuration(seg)
  }

  passEnd = endTime !== null ? endTime : totalDuration
  loopFrom = options.loopStart ?? startTime
  // A zero-length repeat would schedule passes at the same instant forever.
  loopEnabled = !!options.loop && passEnd - loopFrom > 0
  passEndsAt = now + (passEnd - startTime)
  passIndex = 0
  passes = []
  beginPass(now, startTime)
  segmentsScheduled = false
  transportScheduled = false

  scheduleSegments(segments, startTime, passEnd, now, audioContext, passIndex)
  scheduleTransport(now, startTime)
  startSilenceFeed(audioContext, segments, now)
  muteStaleTail(audioContext, now)
  stopRecord = null
  lastReported = { heard: startTime, transport: startTime }

  function report(heard, transport) {
    lastReported = { heard, transport }
    onTimeUpdate(heard)
  }

  // Animation loop for playhead updates
  function tick() {
    const now = audioContext.currentTime

    // Schedule the next pass before the seam arrives, so the boundary is
    // handled by the audio clock rather than by whenever this frame runs.
    if (loopEnabled && !segmentsScheduled && now >= passEndsAt - LOOP_LOOKAHEAD_SEC) {
      scheduleSegments(currentSegments, loopFrom, passEnd, passEndsAt, audioContext, passIndex + 1)
      segmentsScheduled = true
    }
    if (loopEnabled && !transportScheduled && now >= passEndsAt - TRANSPORT_LOOKAHEAD_SEC) {
      scheduleTransport(passEndsAt, loopFrom)
      transportScheduled = true
    }

    const lag = heardLagSeconds(audioContext)

    if (now >= passEndsAt) {
      if (!loopEnabled) {
        // The sources have run out, but the chain's latency is still playing
        // their tail: hold the transport until that has been heard too.
        if (now < passEndsAt + lag) {
          report(heardPosition(now, lag), heardPosition(now, 0))
          animationFrameId = requestAnimationFrame(tick)
          return
        }
        report(passEnd, passEnd)
        stopPlayback()
        if (onEnd) onEnd()
        return
      }
      // Roll the playhead's frame of reference onto the pass that is now
      // sounding. A `while` rather than an `if` because a backgrounded tab
      // stops delivering frames: audio runs on until the last scheduled pass
      // ends, and this catches the bookkeeping up on return.
      while (now >= passEndsAt) {
        playbackStartTime = passEndsAt
        playbackOffset = loopFrom
        passEndsAt += passEnd - loopFrom
        beginPass(playbackStartTime, loopFrom)
        passIndex += 1
        segmentsScheduled = false
        transportScheduled = false
      }
      dropFinishedNodes(now)
      prunePasses(now)
    }

    report(heardPosition(now, lag), heardPosition(now, 0))
    animationFrameId = requestAnimationFrame(tick)
  }

  animationFrameId = requestAnimationFrame(tick)
}

/**
 * Turn looping on or off without interrupting what is already sounding — the
 * loop button is live during playback.
 *
 * Turning it off has to undo any pass already scheduled into the lookahead
 * window, or playback would run one repeat past the click.
 */
export function setPlaybackLoop(enabled, loopStart = null) {
  if (!currentContext) return
  if (enabled) {
    if (loopStart !== null) loopFrom = loopStart
    loopEnabled = passEnd - loopFrom > 0
    // The pass already ran out and the transport is only waiting for the
    // chain's latency to play its tail: the seam has gone by unscheduled, so
    // the repeat starts NOW. Left to tick() it would be booked at the past
    // `passEndsAt` — the sources start late, every later seam overlaps and the
    // playhead runs ahead of the audio.
    const now = currentContext.currentTime
    if (loopEnabled && now >= passEndsAt) restartPassAt(now)
    return
  }
  loopEnabled = false
  // Otherwise playback would run one repeat past the click, since the next pass
  // may already be booked into the lookahead window. stopPlayback covers a
  // transport torn down before the cancelled nodes reach their own `onended`.
  cancelScheduledPass()
}

/**
 * Move the region being played (and looped) while it is sounding.
 *
 * Dragging the edge of a selection under a running loop has to change what the
 * loop plays *now* — waiting for the next play() means auditioning a boundary
 * by ear is a stop/adjust/start cycle per attempt, which is the whole reason
 * the edges are draggable in the first place.
 *
 * Everything here is expressed against the same audio clock the seam is, so
 * adjusting a region does not itself introduce a gap. Three cases:
 *
 * - **The end moved later.** The tail past the old end was never scheduled, so
 *   it is scheduled now, against the pass that is already sounding — its start
 *   time is the old end's context time, so it joins on sample-accurately.
 * - **The end moved earlier, but is still ahead of the play position.** The
 *   nodes sounding are stopped at the new end instead of the old one.
 * - **The end moved behind the play position.** There is nothing left of this
 *   pass to play out, so a looping transport wraps immediately and a
 *   non-looping one ends. This is the one case that jumps, and it jumps because
 *   the alternative is playing audio the user just excluded.
 *
 * A moved *start* needs none of that: it is where the next repeat begins, so it
 * takes effect at the seam like any other loop bookkeeping.
 */
export function setPlaybackRegion(regionStart, regionEnd) {
  if (!currentContext || !currentSegments) return
  // A zero-length or inverted region would schedule passes at the same instant
  // forever. Callers hand these over mid-drag, so ignoring them is routine.
  if (!(regionEnd > regionStart)) return

  const now = currentContext.currentTime
  const prevEnd = passEnd
  const prevEndsAt = passEndsAt

  // Any repeat already booked was booked against the old region.
  cancelScheduledPass()

  loopFrom = regionStart
  passEnd = regionEnd

  // Where the new end falls on the clock, in this pass's frame of reference.
  const endsAt = playbackStartTime + (passEnd - playbackOffset)

  // Past the end already — either the end was dragged behind the play position,
  // or the seam arrived between the last frame and this call, in which case the
  // pass being extended is no longer the pass that is sounding.
  if (endsAt <= now || now >= prevEndsAt) {
    if (loopEnabled) {
      restartPassAt(now)
      return
    }
    stopNodesAt(now, () => true)
    // tick() reports the end and tears the transport down on the next frame.
    passEndsAt = now
    currentPass().until = now
    return
  }

  if (passEnd > prevEnd) {
    scheduleSegments(currentSegments, prevEnd, passEnd, prevEndsAt, currentContext, passIndex)
  } else if (passEnd < prevEnd) {
    stopNodesAt(endsAt, entry => entry.pass <= passIndex)
  }
  passEndsAt = endsAt
  currentPass().until = endsAt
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

  for (const entry of activeNodes) {
    try {
      entry.node.stop()
      entry.node.disconnect()
    } catch {
      // Node may already have stopped
    }
  }
  activeNodes = []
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
  passIndex = 0
  loopEnabled = false
  segmentsScheduled = false
  transportScheduled = false
  currentSegments = null
  currentContext = null
  passes = []
}

/**
 * Get the current playback time.
 */
export function getCurrentPlaybackTime(audioContext) {
  if (!audioContext || activeNodes.length === 0) return null
  return heardPosition(audioContext.currentTime, heardLagSeconds(audioContext))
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
 * The timeline position being heard at context time `now`, `lag` seconds
 * behind the transport: found in whichever pass was sounding then — before the
 * first pass it waits at its start, just after a seam it is still in the tail
 * of the pass before (or several before, on a loop shorter than the lag), and a
 * pass cut short stops where it was cut.
 */
function heardPosition(now, lag) {
  const t = now - Math.max(0, lag)
  for (let i = passes.length - 1; i >= 0; i--) {
    const p = passes[i]
    if (t >= p.at) return p.from + (Math.min(t, p.until) - p.at)
  }
  return passes.length ? passes[0].from : playbackOffset + (now - playbackStartTime)
}

/**
 * Where the TRANSPORT is — the timeline position the effects are being fed —
 * for a reader holding the playhead `heard`. While playing it is the transport
 * itself (`heardPosition` with no lag: across a loop seam or while the latency
 * fills at the start, the playhead plus the latency is NOT it). Stopped, it is
 * where the transport stood when it stopped, as long as the playhead is still
 * where it was left; once the playhead has been moved, the playhead itself.
 *
 * The activity scopes read the timeline around this, so their waveform lines
 * up with their rings, which recorded what the effect was fed.
 */
export function transportPositionFor(heard) {
  if (currentContext && passes.length) return heardPosition(currentContext.currentTime, 0)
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
