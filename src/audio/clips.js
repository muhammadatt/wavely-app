/**
 * The clipboards: the last few cuts and copies, newest first. One of them is
 * the current one, which Paste inserts; copying makes the new clip current.
 *
 * Pure rules over plain clip objects:
 *   { id, name, segments, duration, channels, sampleRate, sourceFormat, kept }
 * `kept` clips are never pushed out by newer ones.
 */
import { v4 as uuidv4 } from 'uuid'
import { segmentBufferIds } from './historyBudget.js'
import { chunkBuffer, chunkRuns, sourceInfo, sourceSamples } from './sources.js'
import { peaksOf, PEAK_SAMPLES } from './monoClip.js'

export const MAX_CLIPS = 5

/** One place always stays free, or the next copy would have nowhere to go. */
export const MAX_KEPT_CLIPS = MAX_CLIPS - 1

/** `clips` with `clip` on top and the oldest one not kept dropped past MAX_CLIPS. */
export function addClip(clips, clip) {
  const out = [clip, ...clips]
  while (out.length > MAX_CLIPS) {
    let i = out.length - 1
    while (i > 0 && out[i].kept) i--
    if (i === 0) break
    out.splice(i, 1)
  }
  return out
}

/**
 * `clips` with the oldest ones let go until the audio ONLY old clips hold fits
 * `budgetBytes`. The current clip and kept ones always stay.
 *
 * @param {Set<string>} liveIds  buffers the open files play, or their undo history holds
 */
export function clipsWithinBudget(clips, { currentId, liveIds, bytesOf, budgetBytes }) {
  const counted = new Set(liveIds)
  const cost = (clip) => {
    let bytes = 0
    for (const id of segmentBufferIds(clip.segments)) {
      if (counted.has(id)) continue
      counted.add(id)
      bytes += bytesOf(id) || 0
    }
    return bytes
  }
  const stays = c => c.id === currentId || c.kept
  let held = 0
  for (const c of clips) if (stays(c)) held += cost(c)
  return clips.filter((c) => {
    if (stays(c)) return true
    const before = new Set(counted)
    const bytes = cost(c)
    if (bytes > 0 && held + bytes > budgetBytes) {
      counted.clear()
      for (const id of before) counted.add(id)
      return false
    }
    held += bytes
    return true
  })
}

/** Audio kept either side of a copied-out piece, for the crossfade a paste makes (joins.js). */
const SPARE_S = 0.01

/**
 * Pieces that play a small part of a buffer nothing but clips holds, moved to
 * buffers of their own: two seconds copied must not keep a closed chapter in
 * memory. A buffer the clips play half of or more is left alone.
 *
 * @param {object[]} clips  changed in place (a clip's `segments` is replaced)
 * @param {Set<string>} heldIds  buffers a file or its history still holds
 * @param {(channels: number, length: number, sampleRate: number) => AudioBuffer} makeBuffer
 * @returns {{ id: string, buffer: AudioBuffer, peaks: object }[]}  the new buffers, for the
 *   caller to store: the clips' segments already name them
 */
export function compactClips(clips, { heldIds, makeBuffer }) {
  const range = ({ sourceBufferId, sourceStart, sourceEnd }) => {
    const b = sourceInfo(sourceBufferId)
    const from = Math.max(0, Math.round((sourceStart - SPARE_S) * b.sampleRate))
    return [from, Math.max(from + 1, Math.min(b.length, Math.round((sourceEnd + SPARE_S) * b.sampleRate)))]
  }
  // Audio out of memory is left where it is: copying it out would mean loading
  // it, and on disk it costs no memory.
  const inMemory = (seg) => {
    const [from, to] = range(seg)
    return chunkRuns(seg.sourceBufferId, from, to).every(run => chunkBuffer(seg.sourceBufferId, run.chunk))
  }
  const loose = seg => seg.sourceBufferId && !heldIds.has(seg.sourceBufferId) && inMemory(seg)
  // The same piece in several clips is copied once.
  const pieces = new Map()
  const played = new Map()
  const keyOf = (seg, [from, to]) => `${seg.sourceBufferId}|${from}|${to}`
  for (const c of clips) {
    for (const seg of c.segments) {
      if (!loose(seg)) continue
      const r = range(seg)
      const key = keyOf(seg, r)
      if (pieces.has(key)) continue
      pieces.set(key, null)
      played.set(seg.sourceBufferId, (played.get(seg.sourceBufferId) ?? 0) + r[1] - r[0])
    }
  }
  const small = seg => loose(seg) && played.get(seg.sourceBufferId) < sourceInfo(seg.sourceBufferId).length / 2
  const added = []
  for (const c of clips) {
    if (!c.segments.some(small)) continue
    c.segments = c.segments.map((seg) => {
      if (!small(seg)) return seg
      const r = range(seg)
      const key = keyOf(seg, r)
      let made = pieces.get(key)
      if (!made) {
        const src = sourceInfo(seg.sourceBufferId)
        const data = Array.from({ length: src.channels }, (_, ch) => sourceSamples(seg.sourceBufferId, ch, r[0], r[1]))
        const buffer = makeBuffer(data.length, r[1] - r[0], src.sampleRate)
        data.forEach((d, ch) => buffer.copyToChannel(d, ch))
        made = { id: uuidv4(), buffer, peaks: { samplesPerPx: PEAK_SAMPLES, channels: data.map(peaksOf) } }
        pieces.set(key, made)
        added.push(made)
      }
      const shift = r[0] / sourceInfo(seg.sourceBufferId).sampleRate
      return {
        ...seg,
        sourceBufferId: made.id,
        sourceStart: seg.sourceStart - shift,
        sourceEnd: seg.sourceEnd - shift,
      }
    })
  }
  return added
}

/** A free name for a clip opened as a file: "Ch 04 (clip).wav", then "(clip 2)". */
export function clipFileName(name, taken) {
  const m = /^(.*?)(\.[A-Za-z0-9]{1,5})?$/.exec(name || 'Audio')
  const base = m[1].replace(/ \(clip(?: \d+)?\)$/, '') || 'Audio'
  const ext = m[2] ?? '.wav'
  const used = new Set(taken)
  for (let n = 1; ; n++) {
    const candidate = `${base} (clip${n > 1 ? ` ${n}` : ''})${ext}`
    if (!used.has(candidate)) return candidate
  }
}
