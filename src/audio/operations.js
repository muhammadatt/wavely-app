import { v4 as uuidv4 } from 'uuid'

/**
 * Recalculate outputStart for all segments from scratch.
 * MUST be called after every operation.
 */
export function recalcOutputStarts(segments) {
  let offset = 0
  for (const seg of segments) {
    seg.outputStart = offset
    offset += getSegmentDuration(seg)
  }
  return segments
}

/**
 * Whether a segment is silence: it names no source and carries a `duration`.
 * A segment holds no audio either way (audio/sources.js reads it by id).
 */
export function isSilence(seg) {
  return seg.sourceBufferId == null
}

/** Get the duration of a segment */
export function getSegmentDuration(seg) {
  if (isSilence(seg)) return seg.duration // SilenceSegment
  return seg.sourceEnd - seg.sourceStart
}

/** Get the outputEnd of a segment */
export function getSegmentOutputEnd(seg) {
  return seg.outputStart + getSegmentDuration(seg)
}

/** Get total timeline duration */
export function getTimelineDuration(segments) {
  if (segments.length === 0) return 0
  const last = segments[segments.length - 1]
  return last.outputStart + getSegmentDuration(last)
}

/**
 * Find which segment contains a given time position.
 * Returns { segment, index, localTime } or null.
 */
export function findSegmentAtTime(segments, time) {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const dur = getSegmentDuration(seg)
    if (time >= seg.outputStart && time < seg.outputStart + dur) {
      return {
        segment: seg,
        index: i,
        localTime: time - seg.outputStart,
      }
    }
  }
  return null
}

/**
 * Two times closer than this are the same boundary (far under one sample).
 *
 * Segment edges are float sums: a split segment's end is `outputStart +
 * (sourceEnd − sourceStart)`, which rounds differently from the time it was
 * split at, so a selection edge and the segment edge made from it routinely
 * disagree by ~1e-14 s. Exact comparisons then misjudge which side of the
 * selection a segment is on — a Cut that removed nothing, an Apply whose
 * render was never spliced in. So splits snap to a boundary within this
 * distance, and segments are placed by their MIDPOINT, never their edges.
 */
export const TIME_EPS = 1e-9

/** The middle of a segment on the timeline — what decides which side it is on. */
function segmentMid(seg) {
  return seg.outputStart + getSegmentDuration(seg) / 2
}

/** True when the segment lies inside [start, end) — call after splitting there. */
export function isSegmentWithin(seg, start, end) {
  const mid = segmentMid(seg)
  return mid > start && mid < end
}

/**
 * The segments covering [start, end), split at both edges — the selection's
 * audio, as Cut and Copy put it on the clipboard.
 */
export function segmentsWithin(segments, start, end) {
  if (start >= end) return []
  let result = splitSegmentsAtTime(segments, start)
  result = splitSegmentsAtTime(result, end)
  return result.filter(seg => isSegmentWithin(seg, start, end))
}

/**
 * The one constructor for a segment that plays a source. It names the source
 * by id and holds no audio (docs/disk-backed-audio-stage-2.md): `sourceEnd`,
 * or the source's `duration` in seconds for a segment that plays all of it.
 */
export function audioSegment({ id = uuidv4(), bufferId, duration, sourceStart = 0, sourceEnd = duration, outputStart = 0 }) {
  if (!bufferId) throw new Error('audioSegment needs a bufferId (silence is a segment with sourceBufferId null)')
  if (!Number.isFinite(sourceEnd)) throw new Error('audioSegment needs sourceEnd, or the source\'s duration')
  return { id, sourceBufferId: bufferId, sourceStart, sourceEnd, outputStart }
}

/** A silence segment of `duration` seconds. */
export function silenceSegment({ id = uuidv4(), duration, outputStart = 0 }) {
  return { id, sourceBufferId: null, duration, outputStart }
}

/**
 * Deep clone a segment array (for undo snapshots). Segments hold no audio,
 * only the id of the source they play.
 */
export function cloneSegments(segments) {
  return segments.map(seg => ({ ...seg }))
}

/**
 * Split the segment array at a specific timeline time.
 * Returns new segment array where the segment at that time
 * is split into two. If time falls on a boundary, no split occurs.
 */
export function splitSegmentsAtTime(segments, time) {
  const result = []
  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segEnd = seg.outputStart + dur

    // Within TIME_EPS of an edge the edge IS the split (see TIME_EPS): no sliver.
    if (time > seg.outputStart + TIME_EPS && time < segEnd - TIME_EPS) {
      const splitOffset = time - seg.outputStart

      if (isSilence(seg)) {
        result.push(silenceSegment({ duration: splitOffset, outputStart: seg.outputStart }))
        result.push(silenceSegment({ duration: dur - splitOffset, outputStart: time }))
      } else {
        // Audio segment
        result.push({
          id: uuidv4(),
          sourceBufferId: seg.sourceBufferId,
          sourceStart: seg.sourceStart,
          sourceEnd: seg.sourceStart + splitOffset,
          outputStart: seg.outputStart,
        })
        result.push({
          id: uuidv4(),
          sourceBufferId: seg.sourceBufferId,
          sourceStart: seg.sourceStart + splitOffset,
          sourceEnd: seg.sourceEnd,
          outputStart: time,
        })
      }
    } else {
      result.push({ ...seg })
    }
  }
  return result
}

/**
 * Delete a region [start, end) from the timeline.
 * Splits at both boundaries, removes middle segments, recalcs outputStart.
 */
export function deleteRegion(segments, start, end) {
  if (start >= end) return segments

  let result = splitSegmentsAtTime(segments, start)
  result = splitSegmentsAtTime(result, end)

  // Remove segments fully within [start, end)
  result = result.filter(seg => !isSegmentWithin(seg, start, end))

  return recalcOutputStarts(result)
}

/**
 * Trim to selection — keep only audio within [start, end).
 */
export function trimToSelection(segments, start, end) {
  if (start >= end) return segments

  let result = splitSegmentsAtTime(segments, start)
  result = splitSegmentsAtTime(result, end)

  result = result.filter(seg => isSegmentWithin(seg, start, end))

  return recalcOutputStarts(result)
}

/**
 * Remove everything before the given time.
 */
export function trimBefore(segments, time) {
  let result = splitSegmentsAtTime(segments, time)
  result = result.filter(seg => segmentMid(seg) > time)
  return recalcOutputStarts(result)
}

/**
 * Remove everything after the given time.
 */
export function trimAfter(segments, time) {
  let result = splitSegmentsAtTime(segments, time)
  result = result.filter(seg => segmentMid(seg) < time)
  return recalcOutputStarts(result)
}

/**
 * Silence a region [start, end) — replace with SilenceSegment of equal duration.
 */
export function silenceRegion(segments, start, end) {
  if (start >= end) return segments

  let result = splitSegmentsAtTime(segments, start)
  result = splitSegmentsAtTime(result, end)

  const silenceDuration = end - start
  const newResult = []

  let replaced = false
  for (const seg of result) {
    const isInside = isSegmentWithin(seg, start, end)

    if (isInside) {
      if (!replaced) {
        newResult.push(silenceSegment({ duration: silenceDuration, outputStart: start }))
        replaced = true
      }
      // Skip remaining segments inside the region
    } else {
      newResult.push(seg)
    }
  }

  return recalcOutputStarts(newResult)
}

/**
 * Split at playhead position.
 */
export function splitAtPlayhead(segments, time) {
  const result = splitSegmentsAtTime(segments, time)
  return recalcOutputStarts(result)
}

/**
 * Insert clipboard segments at a given position.
 */
export function insertSegments(segments, position, clipboardSegments) {
  let result = splitSegmentsAtTime(segments, position)

  // Complementary tests, so no segment can fall in neither list.
  const before = result.filter(seg => segmentMid(seg) < position)
  const after = result.filter(seg => segmentMid(seg) >= position)

  const inserted = clipboardSegments.map(seg => ({ ...seg, id: uuidv4() }))

  return recalcOutputStarts([...before, ...inserted, ...after])
}

/**
 * Channel `ch` of a segment's source. A timeline can hold audio with fewer
 * channels than the file (a mono clip pasted into a stereo file, or copied
 * before a conversion to mono was undone); its last channel then stands in, as
 * it does in playback and on the waveform, where getChannelData would throw.
 */
export function sourceChannelData(buffer, ch) {
  return buffer.getChannelData(Math.min(ch, (buffer.numberOfChannels ?? ch + 1) - 1))
}

/**
 * Insert `duration` seconds of silence at `position`; everything after it moves later.
 */
export function insertSilence(segments, position, duration) {
  if (!(duration > 0)) return segments
  return insertSegments(segments, position, [silenceSegment({ duration })])
}

/**
 * Where a selection sits after `duration` seconds went in at `position`, so it
 * still covers the audio it covered: it moves with audio after the insert, and
 * grows when the insert landed inside it.
 */
export function selectionAfterInsert(selection, position, duration) {
  if (!selection) return null
  const { start, end } = selection
  return {
    start: start >= position - TIME_EPS ? start + duration : start,
    end: end > position + TIME_EPS ? end + duration : end,
  }
}

/**
 * Replace segments in a region [start, end) with a new segment
 * playing the first `end - start` seconds of source `newBufferId`.
 */
export function replaceRegionWithBuffer(segments, start, end, newBufferId) {
  if (start >= end) return segments

  let result = splitSegmentsAtTime(segments, start)
  result = splitSegmentsAtTime(result, end)

  const newResult = []
  let replaced = false

  for (const seg of result) {
    const isInside = isSegmentWithin(seg, start, end)

    if (isInside) {
      if (!replaced) {
        newResult.push(audioSegment({ bufferId: newBufferId, sourceEnd: end - start, outputStart: start }))
        replaced = true
      }
    } else {
      newResult.push(seg)
    }
  }

  // A region that STARTS at the end of the timeline covers no segment (Mix
  // Paste with the playhead at the end): the new audio goes on the end.
  if (!replaced && start >= getTimelineDuration(result) - TIME_EPS) {
    newResult.push(audioSegment({ bufferId: newBufferId, sourceEnd: end - start, outputStart: start }))
  }

  return recalcOutputStarts(newResult)
}
