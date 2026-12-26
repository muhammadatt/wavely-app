/**
 * The rolling playback scheduler: plays a timeline on a clock into an output
 * node, a few seconds at a time (design: docs/disk-backed-audio-stage-2.md,
 * section 4.4; step 3).
 *
 * A pass over [from, end) is planned as PIECES (playbackPlan.js: the part of
 * one segment in one chunk of its source) without touching any audio. Then,
 * every time `pump` runs (an animation frame, a timer, a chunk arriving):
 *
 *   - pieces that start within SCHEDULE_HORIZON_SEC of the clock get their
 *     source node, in order, as long as their chunk is in memory;
 *   - chunks needed within a further LOAD_AHEAD_SEC are held: pinned, and
 *     loaded when they are on disk. A chunk stays held until its node ends;
 *   - a looping pass books its repeat just ahead of the seam, at the exact
 *     context frame the pass ends (the loop rule playback.js always had), and
 *     the chunks the repeat starts with are held like any other, so a loop
 *     wrap does not wait for the disk.
 *
 * So a file of any length costs a handful of nodes and the chunks around the
 * playhead, and nothing here needs the whole file in memory.
 *
 * ⚠ IT NEVER PLAYS A GAP AS SILENCE AND NEVER STARTS A NODE LATE. A node
 * started after its time plays from its beginning anyway: late against the
 * playhead and on top of the piece after it. When the next piece cannot start
 * on time — its chunk has not loaded (an UNDERRUN, or a Play from cold audio),
 * or nothing pumped for longer than the horizon — the pass STALLS there: what
 * is scheduled plays out, the position holds, `onWaiting(true)` fires, and
 * when the chunk is in memory a new pass starts from that exact frame a few
 * milliseconds ahead of the clock. No sample is skipped or played twice; the
 * stall is heard as a pause.
 *
 * One instance plays the editor's file into the effect chain (playback.js,
 * which also owns the playhead, the chain's latency and the audio session).
 * Multi-track runs one per track on the same clock, each into its own output.
 *
 * Nothing here knows about Vue, the effect chain or the store: audio comes
 * through `audio` ({ resident, buffer, hold }; default: audio/sources.js), so
 * tests drive it with a fake clock and chunks that arrive when they say.
 */
import { getSegmentDuration } from './operations.js'
import { planPieces } from './playbackPlan.js'
import { chunkBuffer, copySamples, holdChunks, sourceInfo } from './sources.js'

/** Source nodes exist for pieces that start within this much of the clock. */
export const SCHEDULE_HORIZON_SEC = 10
/**
 * Chunks are held (pinned, loaded) this much further ahead. With the horizon
 * that is 20 s, about two chunks, so a chunk has at least this long to load
 * before its piece would be scheduled, and the horizon again before it sounds.
 */
export const LOAD_AHEAD_SEC = 10

// How far ahead of the loop seam the next pass is scheduled. Long enough to
// absorb a badly delayed animation frame, short enough that a loop toggled off
// mid-pass rarely has to cancel anything already scheduled.
export const LOOP_LOOKAHEAD_SEC = 0.15
// A hidden tab gets no animation frames and its timers run about once a
// second, so repeats are booked further ahead there, or every seam is missed.
export const HIDDEN_LOOP_LOOKAHEAD_SEC = 2.5

// Effects carrying a pre-rendered envelope are re-anchored on a shorter lead.
// Re-anchoring is destructive — it stops the pass that is still sounding at the
// boundary and points the effect's meter at the new pass — so the window where
// the meter reads the pass that has not started yet is kept to under two
// animation frames.
export const TRANSPORT_LOOKAHEAD_SEC = 0.06

// A piece whose chunk is still out of memory this close to its start cannot be
// started on time: the pass stalls there.
const STALL_MARGIN_SEC = 0.03
// A pass resumed after a stall starts this far ahead of the clock, so its
// first node is booked before its time (a render quantum is 3 ms).
const RESUME_LEAD_SEC = 0.03
// A piece this far past its start time was missed (nothing pumped): starting
// it now would play it late. Under it is rounding to the frame grid.
const LATE_SEC = 0.002

// How long a pass is kept after it ended: comfortably past any chain latency.
const PASS_HISTORY_SEC = 5
const PASS_HISTORY_MAX = 512
// Repeats booked at once. Only a loop shorter than the lookahead books several.
const MAX_BOOKED_REPEATS = 64
// The timer that pumps when no animation frame does (a hidden tab).
const PUMP_INTERVAL_MS = 200

const noop = () => {}

/**
 * Audio for the scheduler from the editor's sources (audio/sources.js).
 * `resident(piece)`: its chunks are in memory. `buffer(piece)`: the
 * AudioBuffer its node plays, or null. `hold(piece)`: `{ release, ready }`.
 */
export function sourceAudio(context) {
  // Whole buffers built for sources at another rate than the context that are
  // stored in several chunks (playbackPlan.js). Dropped when the transport stops.
  const wholeBuffers = new Map()
  function resident(piece) {
    for (let n = piece.chunk; n <= piece.lastChunk; n++) {
      if (!chunkBuffer(piece.sourceId, n)) return false
    }
    return true
  }
  return {
    resident,
    buffer(piece) {
      if (!piece.whole) return chunkBuffer(piece.sourceId, piece.chunk)
      if (!resident(piece)) return null
      // One chunk: the stored buffer is the whole source.
      if (piece.lastChunk === 0) return chunkBuffer(piece.sourceId, 0)
      let buffer = wholeBuffers.get(piece.sourceId)
      if (!buffer) {
        const info = sourceInfo(piece.sourceId)
        buffer = context.createBuffer(info.channels, info.length, info.sampleRate)
        for (let ch = 0; ch < info.channels; ch++) copySamples(piece.sourceId, ch, 0, info.length, buffer.getChannelData(ch))
        wholeBuffers.set(piece.sourceId, buffer)
      }
      return buffer
    },
    hold: piece => holdChunks(piece.sourceId, piece.chunk, piece.lastChunk, 'playback'),
    clear: () => wholeBuffers.clear(),
  }
}

const holdKey = piece => `${piece.sourceId}\n${piece.chunk}\n${piece.lastChunk}`

/**
 * @param {object} options
 * @param {BaseAudioContext} options.context  the clock (`currentTime`, `sampleRate`) and the node factory
 * @param {AudioNode|(() => AudioNode)} options.output  where every source node connects
 * @param {object} [options.audio]            see `sourceAudio`
 * @param {(at: number, from: number) => void} [options.onTransport]
 *   a pass will begin (or resume) at context time `at` from timeline `from`:
 *   for whatever else is scheduled against the same clock
 * @param {(waiting: boolean) => void} [options.onWaiting]  the pass stalled for audio, or resumed
 * @param {(err: Error) => void} [options.onError]  a chunk could not be loaded; the scheduler has stopped
 * @param {() => boolean} [options.isHidden]  the page gets no animation frames
 * @param {number} [options.timerMs]          the fallback pump's period; 0 for none
 */
export function createPlaybackScheduler({
  context,
  output,
  audio = sourceAudio(context),
  onTransport = noop,
  onWaiting = noop,
  onError = noop,
  isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  timerMs = PUMP_INTERVAL_MS,
} = {}) {
  const rate = context.sampleRate
  const outputNode = typeof output === 'function' ? output : () => output

  let running = false
  let segments = null
  // { node, endsAt, pass, piece } — endsAt is context time, used to drop
  // finished nodes; `pass` is the pass that scheduled the node, so a repeat
  // booked ahead can be cancelled exactly; `piece` names the chunk it holds.
  let nodes = []

  let passSeq = 0
  let passIndex = 0     // id of the pass that is sounding
  let passAt = 0        // context time at which it began
  let passFrom = 0      // timeline position at which it began
  let passEnd = 0       // timeline position where every pass ends
  let passEndsAt = 0    // context time of this pass's end (Infinity while stalled)
  // `loopFrom` is the timeline position each *repeat* starts from, which is
  // not necessarily where the first pass started: playing a whole file from
  // the middle loops back to zero, not back to the middle.
  let loopEnabled = false
  let loopFrom = 0

  // A pass's pieces and how many have their node: { pieces, next, shift, pass }.
  // `shift` is the context frame its timeline frame 0 plays at (playbackPlan.js).
  let cur = { pieces: [], next: 0, shift: 0, pass: 0 }
  // Repeats booked ahead of the seam, in order: the same, plus { at, endsAt, transport }.
  let booked = []
  // { pos, when }: stalled at timeline `pos`, which was due at context time `when`.
  let waiting = null
  let toldWaiting = false

  // The passes still being HEARD: { at, from, until } — the context time a pass
  // began, the timeline position it began at, and the context time its audio
  // stopped (the current pass's `until` follows `passEndsAt`). A consumer with
  // latency hears what was scheduled a while ago, possibly more than one short
  // loop ago, and a pass can be cut mid-way, so a position is mapped through
  // this record rather than through the current pass alone.
  let passes = []

  /** key → { release, ready }: the chunks held for what plays soon. */
  const holds = new Map()
  let timer = null

  // ── Passes ────────────────────────────────────────────────────────────────
  function beginPass(at, from) {
    passes.push({ at, from, until: passEndsAt })
    if (passes.length > PASS_HISTORY_MAX) passes.splice(0, passes.length - PASS_HISTORY_MAX)
  }

  const currentPass = () => passes[passes.length - 1]

  /** Forget passes that ended long enough ago that nothing still sounds from them. */
  function prunePasses(now) {
    while (passes.length > 1 && passes[0].until < now - PASS_HISTORY_SEC) passes.shift()
  }

  /** The pieces of timeline [from, passEnd) sounding from context time `at`. */
  function planFrom(from, at, shift = Math.round((at - from) * rate), pass = passIndex) {
    return { pieces: planPieces(segments, from, passEnd, at, rate, shift), next: 0, shift, pass }
  }

  const planned = list => list.next >= list.pieces.length

  // ── Nodes ─────────────────────────────────────────────────────────────────
  function startNode(piece, buffer, pass) {
    const node = context.createBufferSource()
    node.buffer = buffer
    node.connect(outputNode())

    // Disconnect on end rather than only when the tracking array is pruned:
    // a repeat cancelled by setLoop is stopped at a *future* time, so there is
    // no moment at which the caller can safely disconnect it, and the pruning
    // paths would otherwise drop the reference while the node is still wired
    // into the graph.
    node.onended = () => {
      try {
        node.disconnect()
      } catch {
        // Already disconnected.
      }
    }

    node.start(piece.when, piece.offset, piece.duration)
    nodes.push({ node, endsAt: piece.endsAt, pass, piece })
  }

  function dropFinishedNodes(now) {
    if (nodes.length === 0) return
    nodes = nodes.filter((entry) => {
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
   * they actually stop, so dropping them here would leave the graph holding
   * nodes nothing has a reference to. Their `onended` frees them.
   */
  function stopNodesAt(at, pred) {
    for (const entry of nodes) {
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
   * Undo the repeats already booked. Stopping them at the seam — the first
   * one's own start time — leaves the pass that is sounding untouched.
   */
  function cancelBooked() {
    if (booked.length) stopNodesAt(passEndsAt, entry => entry.pass > passIndex)
    booked = []
  }

  /**
   * Give pieces their nodes, in order, up to the horizon. Stops at the first
   * piece whose chunk is not in memory; on the pass that is sounding
   * (`sounding`), stalls there when that piece can no longer start on time.
   */
  function fill(list, now, sounding) {
    while (list.next < list.pieces.length) {
      const piece = list.pieces[list.next]
      if (piece.when > now + SCHEDULE_HORIZON_SEC) return
      if (sounding && piece.when < now - LATE_SEC) {
        stall(piece)
        return
      }
      const buffer = audio.buffer(piece)
      if (!buffer) {
        if (sounding && now >= piece.when - STALL_MARGIN_SEC) stall(piece)
        return
      }
      startNode(piece, buffer, list.pass)
      list.next++
    }
  }

  /** Nothing can be started for `piece` on time: hold the position at its start. */
  function stall(piece) {
    cancelBooked()
    const pass = currentPass()
    if (pass) pass.until = Math.min(pass.until, piece.when)
    waiting = { pos: piece.tl, when: piece.when }
    passEndsAt = Infinity
  }

  /** Start a pass at context time `at` from timeline `from`, to `passEnd`. */
  function beginFrom(at, from) {
    passIndex = ++passSeq
    passAt = at
    passFrom = from
    passEndsAt = at + (passEnd - from)
    beginPass(at, from)
    booked = []
    cur = planFrom(from, at)
    onTransport(at, from)
  }

  /**
   * Start a fresh pass from the loop start at context time `at`, cutting off
   * whatever is sounding. Used when the play position ends up outside the
   * region — the only case where a jump is the right answer, since there is
   * no longer anything to play out.
   */
  function restartPassAt(at) {
    stopNodesAt(at, () => true)
    // The pass being cut stops sounding here, wherever it had got to.
    const cut = currentPass()
    if (cut) cut.until = Math.min(cut.until, at)
    waiting = null
    beginFrom(at, loopFrom)
  }

  /** Stalled: start again from where it held, once the audio there is in memory. */
  function tryResume(now) {
    const at = Math.max(now + RESUME_LEAD_SEC, waiting.when)
    const list = planFrom(waiting.pos, at, undefined, passIndex)
    const first = list.pieces[0]
    if (first && !audio.resident(first)) {
      // Kept as the pass's plan so its chunks are held while they load.
      cur = list
      return
    }
    const from = waiting.pos
    waiting = null
    beginFrom(at, from)
  }

  // ── The pump ──────────────────────────────────────────────────────────────
  function pump(now = context.currentTime) {
    if (!running) return
    try {
      step(now)
    } catch (err) {
      fail(err)
      return
    }
    if (!running) return
    const isWaiting = !!waiting
    if (isWaiting !== toldWaiting) {
      toldWaiting = isWaiting
      onWaiting(isWaiting)
    }
  }

  function step(now) {
    if (!waiting) fill(cur, now, true)

    // Roll onto the pass that is now sounding. A `while` rather than an `if`
    // because a loop can be shorter than the time between two pumps. (A pass
    // that ended here has all its nodes, or `fill` just stalled it.)
    while (!waiting && loopEnabled && now >= passEndsAt) {
      const next = booked.shift()
      if (!next) {
        // The seam went by with nothing booked (nothing pumped in time).
        restartPassAt(now + RESUME_LEAD_SEC)
      } else {
        passIndex = next.pass
        passAt = next.at
        passFrom = loopFrom
        passEndsAt = next.endsAt
        beginPass(passAt, loopFrom)
        cur = next
        if (!next.transport) onTransport(passAt, loopFrom)
      }
      fill(cur, now, true)
    }

    if (waiting) {
      tryResume(now)
      if (!waiting) fill(cur, now, true)
    }

    if (!waiting && loopEnabled) {
      // Book the repeat before the seam arrives, so the boundary is handled by
      // the audio clock rather than by whenever this runs. Each repeat starts
      // on the frame after the pass before it ends.
      const lookahead = isHidden() ? HIDDEN_LOOP_LOOKAHEAD_SEC : LOOP_LOOKAHEAD_SEC
      const first = Math.round(loopFrom * rate)
      const last = Math.round(passEnd * rate)
      let tail = booked.length ? booked[booked.length - 1] : { ...cur, endsAt: passEndsAt }
      while (planned(tail) && now >= tail.endsAt - lookahead && booked.length < MAX_BOOKED_REPEATS) {
        const list = planFrom(loopFrom, tail.endsAt, tail.shift + last - first, ++passSeq)
        list.at = tail.endsAt
        list.endsAt = tail.endsAt + (passEnd - loopFrom)
        list.transport = false
        booked.push(list)
        fill(list, now, false)
        tail = list
      }
      for (const list of booked) {
        if (planned(list)) continue
        fill(list, now, false)
        if (!planned(list)) break
      }
      const next = booked[0]
      if (next && !next.transport && now >= passEndsAt - TRANSPORT_LOOKAHEAD_SEC) {
        next.transport = true
        onTransport(passEndsAt, loopFrom)
      }
    }

    dropFinishedNodes(now)
    prunePasses(now)
    holdAhead(now)
  }

  /**
   * Hold the chunks of everything that plays before `now` + horizon + load-
   * ahead (and of every node still sounding), and let go of the rest.
   */
  function holdAhead(now) {
    const limit = now + SCHEDULE_HORIZON_SEC + LOAD_AHEAD_SEC
    const want = new Map()
    for (const entry of nodes) want.set(holdKey(entry.piece), entry.piece)
    const add = (list) => {
      for (let i = list.next; i < list.pieces.length; i++) {
        const piece = list.pieces[i]
        if (piece.when > limit) break
        const key = holdKey(piece)
        if (!want.has(key)) want.set(key, piece)
      }
    }
    add(cur)
    for (const list of booked) add(list)
    if (loopEnabled && !waiting) {
      // The repeat after everything booked: where a wrap will need audio.
      const tailEndsAt = booked.length ? booked[booked.length - 1].endsAt : passEndsAt
      if (tailEndsAt <= limit) add(planFrom(loopFrom, tailEndsAt))
    }

    for (const [key, held] of holds) {
      if (want.has(key)) continue
      holds.delete(key)
      held.release()
    }
    for (const [key, piece] of want) {
      if (holds.has(key)) continue
      const held = audio.hold(piece)
      holds.set(key, held)
      const mine = () => holds.get(key) === held
      if (audio.resident(piece)) held.ready.catch(err => { if (mine()) fail(err) })
      else held.ready.then(() => { if (mine()) pump() }, (err) => { if (mine()) fail(err) })
    }
  }

  function releaseHolds() {
    for (const held of holds.values()) held.release()
    holds.clear()
  }

  function fail(err) {
    stop()
    onError(err)
  }

  // ── The transport's verbs ─────────────────────────────────────────────────
  /**
   * Play timeline [from, end) of `segs`, starting now.
   * @param {{ loop?: boolean, loopStart?: number|null }} [options] `loopStart`
   *   is where a repeat begins, defaulting to `from`.
   */
  function start(segs, from, end = null, options = {}) {
    stop()
    running = true
    segments = segs
    const now = context.currentTime

    let total = 0
    for (const seg of segs) total += getSegmentDuration(seg)
    passEnd = end !== null ? end : total
    loopFrom = options.loopStart ?? from
    // A zero-length repeat would schedule passes at the same instant forever.
    loopEnabled = !!options.loop && passEnd - loopFrom > 0
    passes = []
    waiting = null
    toldWaiting = false
    beginFrom(now, from)

    if (timerMs > 0 && typeof setInterval === 'function') {
      timer = setInterval(() => pump(), timerMs)
      timer.unref?.()
    }
    pump(now)
  }

  /**
   * Turn looping on or off without interrupting what is already sounding — the
   * loop button is live during playback.
   *
   * Turning it off has to undo any repeat already booked, or playback would
   * run one repeat past the click.
   */
  function setLoop(enabled, loopStart = null) {
    if (!running) return
    if (enabled) {
      if (loopStart !== null) loopFrom = loopStart
      loopEnabled = passEnd - loopFrom > 0
      // The pass already ran out and the transport is only waiting for its
      // consumer's latency to play the tail: the seam has gone by unbooked, so
      // the repeat starts NOW. Booked at the past `passEndsAt` the sources
      // would start late, every later seam would overlap and the position
      // would run ahead of the audio.
      const now = context.currentTime
      if (loopEnabled && now >= passEndsAt) restartPassAt(now)
      pump(now)
      return
    }
    loopEnabled = false
    cancelBooked()
  }

  /**
   * Move the region being played (and looped) while it is sounding.
   *
   * Dragging the edge of a selection under a running loop has to change what
   * the loop plays *now* — waiting for the next play() means auditioning a
   * boundary by ear is a stop/adjust/start cycle per attempt, which is the
   * whole reason the edges are draggable in the first place.
   *
   * Everything here is expressed against the same audio clock the seam is, so
   * adjusting a region does not itself introduce a gap. Three cases:
   *
   * - **The end moved later.** What lies past the old end is planned now,
   *   against the pass that is already sounding — it starts on the frame the
   *   old end fell on, so it joins on sample-accurately.
   * - **The end moved earlier, but is still ahead of the play position.** The
   *   nodes sounding are stopped at the new end instead of the old one, and
   *   what was not scheduled yet is planned again up to it.
   * - **The end moved behind the play position.** There is nothing left of
   *   this pass to play out, so a looping transport wraps immediately and a
   *   non-looping one ends. This is the one case that jumps, and it jumps
   *   because the alternative is playing audio the user just excluded.
   *
   * A moved *start* needs none of that: it is where the next repeat begins, so
   * it takes effect at the seam like any other loop bookkeeping.
   */
  function setRegion(regionStart, regionEnd) {
    if (!running) return
    // A zero-length or inverted region would schedule passes at the same
    // instant forever. Callers hand these over mid-drag, so ignoring them is
    // routine.
    if (!(regionEnd > regionStart)) return

    const now = context.currentTime
    const prevEnd = passEnd
    const prevEndsAt = passEndsAt

    // Any repeat already booked was booked against the old region.
    cancelBooked()

    loopFrom = regionStart
    passEnd = regionEnd

    if (waiting) {
      // Stalled: nothing is sounding. It resumes toward the new end, unless
      // the end is now behind where it holds.
      if (waiting.pos >= passEnd) {
        if (loopEnabled) {
          waiting.pos = loopFrom
        } else {
          waiting = null
          cur = { pieces: [], next: 0, shift: cur.shift, pass: passIndex }
          passEndsAt = now
          currentPass().until = Math.min(currentPass().until, now)
        }
      }
      pump(now)
      return
    }

    // Where the new end falls on the clock, in this pass's frame of reference.
    const endsAt = passAt + (passEnd - passFrom)

    // Past the end already — either the end was dragged behind the play
    // position, or the seam arrived between the last pump and this call, in
    // which case the pass being extended is no longer the pass that is
    // sounding.
    if (endsAt <= now || now >= prevEndsAt) {
      if (loopEnabled) {
        restartPassAt(now)
        pump(now)
        return
      }
      stopNodesAt(now, () => true)
      // The owner sees `ended` on its next frame and tears the transport down.
      cur = { pieces: [], next: 0, shift: cur.shift, pass: passIndex }
      passEndsAt = now
      currentPass().until = now
      return
    }

    // What has no node yet is planned again, up to the new end, on the frames
    // this pass already plays on.
    const scheduledTo = planned(cur) ? prevEnd : cur.pieces[cur.next].tl
    const from = Math.min(scheduledTo, passEnd)
    cur = planFrom(from, passAt + (from - passFrom), cur.shift)
    if (passEnd < prevEnd) stopNodesAt(endsAt, entry => entry.pass <= passIndex)
    passEndsAt = endsAt
    currentPass().until = endsAt
    pump(now)
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    for (const entry of nodes) {
      try {
        entry.node.stop()
        entry.node.disconnect()
      } catch {
        // Node may already have stopped
      }
    }
    nodes = []
    releaseHolds()
    audio.clear?.()
    running = false
    loopEnabled = false
    booked = []
    cur = { pieces: [], next: 0, shift: 0, pass: 0 }
    waiting = null
    segments = null
    passes = []
  }

  /**
   * The timeline position sounding at context time `now`, as heard `lag`
   * seconds later: found in whichever pass was sounding then — before the
   * first pass it waits at its start, just after a seam it is still in the
   * tail of the pass before (or several before, on a loop shorter than the
   * lag), and a pass cut short or stalled stops where it was cut.
   */
  function positionAt(now, lag = 0) {
    const t = now - Math.max(0, lag)
    for (let i = passes.length - 1; i >= 0; i--) {
      const p = passes[i]
      if (t >= p.at) return p.from + (Math.min(t, p.until) - p.at)
    }
    return passes.length ? passes[0].from : passFrom + (now - passAt)
  }

  return {
    start,
    stop,
    pump,
    setLoop,
    setRegion,
    positionAt,
    get running() { return running },
    /** Stalled for audio that is not in memory yet. */
    get waiting() { return !!waiting },
    get looping() { return loopEnabled },
    /** Timeline position where the pass ends. */
    get passEnd() { return passEnd },
    /** Context time the sounding pass ends at; Infinity while stalled. */
    get passEndsAt() { return passEndsAt },
    /** The sources have run out and nothing more will be scheduled. */
    ended(now = context.currentTime) {
      return running && !loopEnabled && !waiting && now >= passEndsAt
    },
    /** For tests and the check script: nodes still tracked, and chunks held. */
    get nodeCount() { return nodes.length },
    get heldKeys() { return [...holds.keys()] },
  }
}
