/**
 * The clipboards: the last few cuts and copies, newest first. One of them is
 * the current one, which Paste inserts; copying makes the new clip current.
 *
 * Pure rules over plain clip objects:
 *   { id, name, segments, duration, channels, sampleRate, sourceFormat, kept }
 * `kept` clips are never pushed out by newer ones.
 */
import { segmentBufferIds } from './historyBudget.js'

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
 * @param {Set<string>} liveIds  buffers the open files play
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
