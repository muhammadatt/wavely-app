import { getSegmentDuration } from './operations.js'
import { forEachRun, isSilence } from './sources.js'
import { runSteps } from './regionAudio.js'
import {
  ALIGN_BLOCK_MS, alignDbForRms, gatedRmsFromBlocks,
} from './dsp/inputAlign.js'

/**
 * How much of a region the measured-parameter paths analyse, and from where.
 *
 * ⚠ SPLIT OUT OF processing.js SO IT CAN BE IMPORTED UNDER NODE. That file
 * pulls Vite `?worker&url` specifiers which only the bundler resolves, so
 * nothing in it is reachable from `node --test` — and the arithmetic here is
 * exactly the kind that fails silently and expensively. Same reasoning, and
 * the same remedy, as effects/softClipperParams.js.
 */

/**
 * Cap on how much audio one measurement pass renders, in seconds.
 *
 * It exists for knob latency, not for accuracy: the whole 35.5 s reference file
 * measures in ~230 ms, so a long selection has to be bounded or a drag stalls.
 */
export const AUTO_MAKEUP_MAX_ANALYSIS_S = 30

/**
 * Which slice of a region to measure, when the region is longer than the cap.
 *
 * ⚠ ANCHORED AT THE REGION'S START. IT WAS CENTRED, AND CENTRING WAS A BUG THAT
 * COST UP TO 7.9 dB OF MAKEUP.
 *
 * Reported from use: a file peak-normalised to −1 dBFS came out of FET Punch on
 * the stock Vocal Punch preset at −3.14 dBFS — compressed, and looking as
 * though no makeup had been applied. It had: 8.10 dB of it, against the 10.25
 * a whole-file measurement asks for.
 *
 * THE MECHANISM IS A COLD DETECTOR, and it bites precisely because the makeup
 * is PEAK-referenced. A centred window renders an excerpt starting in the
 * MIDDLE of speech with the compressor's envelope at zero, so the first
 * milliseconds pass essentially uncompressed: measured on the reported file,
 * the excerpt's output peak is −9.57 dBFS **1 ms in**, where the same span
 * taken from a whole-file render peaks at −11.24. Discard 50 ms of the excerpt
 * and the two agree exactly. One cold-start sample sets the peak reference, and
 * `makeup = inputPeak / outputPeak` is then short by the whole difference.
 *
 * ⚠ THE PREMISE THE CENTRING RESTED ON WAS STALE, and that is the reusable
 * lesson. The comment above this used to read "the RMS ratio is stable across a
 * representative stretch" — true, and written when the makeup was RMS-
 * referenced. A single cold-start sample cannot move an RMS; it entirely
 * determines a peak. The measurement's reference changed and the sampling
 * strategy that served it did not.
 *
 * ANCHORING AT THE START IS RIGHT RATHER THAN MERELY BETTER: the apply path
 * renders the whole selection with a cold detector from the selection's start,
 * so a window taken from the start reproduces the cold start the applied audio
 * actually has, instead of manufacturing one mid-phrase.
 *
 * ⚠ THAT LAST SENTENCE IS NO LONGER TRUE OF TWO STAGES, AND THE ANCHORING IS
 * STILL RIGHT — the two facts belong together, because they arrived from
 * different branches and the first looks like it should undo the second.
 * `applyWorkletRegion` now takes an opt-in `preRollSamples`, and OptoSmooth and
 * Scheps ask for 2 s of it, so THEIR applied audio reaches the region with a
 * warm detector while this window still solves against a cold one. The warm
 * number is the correct one; this window's is the one that is off.
 *
 * Measured, warm-apply makeup minus cold-window makeup, by how far the material
 * DROPS in level across the region boundary (loud passage, then a quieter
 * selection — a warm detector enters that gain-reduced and a cold one does not):
 *
 *   drop across the edge    PR 40     PR 60     PR 75     PR 90
 *     0 dB (flat)          +0.011    +0.009    +0.002    +0.000
 *     6 dB                 +0.030    +0.010    +0.003    +0.000
 *    18 dB                 +0.341    +0.041    +0.020    +0.013
 *    25 dB                 +0.369    +0.584    +0.039    +0.024
 *   quieter before        <0.001    <0.001    <0.001    <0.001
 *
 * ⚠ THE AXIS IS THE LEVEL STEP, NOT THE COMPRESSION DEPTH, which is the
 * opposite of the centring bug above and the reason one is a report and this is
 * a footnote. That bug grew with depth and applied to every file; this needs a
 * loud passage butted directly against a much quieter selection, and is 0.03 dB
 * or less on anything gentler than a 6 dB step.
 *
 * ⚠ AND THE PERCENTILE REFERENCE DOES NOT RESCUE THIS ONE — worth stating
 * because the paragraph above says it rescued Scheps from the centring bug, and
 * the inference does not carry. Under a 25 dB step the percentile error (0.584
 * dB) is LARGER than the peak error (0.262), because the two failures are not
 * the same shape: a cold start mis-measures the first few milliseconds, which a
 * percentile ignores and a peak does not, whereas a warm detector enters a
 * quiet region compressed and holds the WHOLE opening down — a bulk shift, which
 * is exactly what a percentile does see. Immunity to one is not immunity to the
 * other.
 *
 * Left as it is rather than fixed: teaching this window about `preRollSamples`
 * means rendering the lead-in on every knob-drag measurement, which is the
 * latency this cap exists to bound, for a correction that is under 0.05 dB on
 * anything but a pathological edge. Pinned in
 * test/dsp/previewApplyConvergence.test.js so it cannot widen unnoticed.
 *
 * ⚠ WHAT IS STILL APPROXIMATE: a peak later in the region than the cap is not
 * seen, so on a selection longer than AUTO_MAKEUP_MAX_ANALYSIS_S the makeup can
 * still be a little generous. That is inherent to capping a measurement of an
 * extremum — a peak is not a quantity a representative excerpt can report — and
 * it is now the only approximation left here. Raising the cap trades directly
 * against knob latency: the whole 35.5 s file measures in ~230 ms.
 *
 * @returns {{start: number, end: number}} The span to render and measure.
 */
export function analysisWindow(start, end, maxSeconds = AUTO_MAKEUP_MAX_ANALYSIS_S) {
  if (!(end - start > maxSeconds)) return { start, end }
  return { start, end: start + maxSeconds }
}

/**
 * A VOICE PROFILE'S EXCERPT (the speaker's median F0 and rumble corner,
 * `measureVoiceProfile`): `VOICE_PROFILE_SAMPLE_S` of audio taken as
 * `VOICE_PROFILE_BLOCKS` equal blocks spread evenly over [start, end), first at
 * the start and last at the end; the whole span when it is no longer than that.
 *
 * The profile is a property of the SPEAKER, so it is measured once per file
 * version rather than once per selection, and a spread excerpt describes the
 * file better than its first half-minute. Measured on a 136 s narration (F0 in
 * Hz): 30 s windows at 0 / 30 / 60 / 90 s read 177.7 / 179.0 / 184.7 / 183.5
 * (the per-selection spread this replaced), the whole file 182.7, 15 s in 5
 * blocks 178.0 in 0.33 s against ~0.65–1 s for a 30 s window. The F0 sets SPEED
 * AUTO's release (16 periods, clamped), so a few per cent is a few ms of release.
 * ⚠ The tracker is stateful (holds, a rolling median), so the excerpt is fewer
 * SECONDS of audio, never thinned frames; the 4 joins cost a frame or two each.
 *
 * @returns {{start: number, end: number}[]}
 */
export const VOICE_PROFILE_SAMPLE_S = 15
export const VOICE_PROFILE_BLOCKS = 5
export function voiceProfileSpans(start, end, totalS = VOICE_PROFILE_SAMPLE_S, blocks = VOICE_PROFILE_BLOCKS) {
  const dur = end - start
  if (!(dur > 0)) return []
  if (dur <= totalS) return [{ start, end }]
  if (blocks < 2) return [{ start, end: start + totalS }]
  const len = totalS / blocks
  return Array.from({ length: blocks }, (_, i) => {
    const s = start + (i * (dur - len)) / (blocks - 1)
    return { start: s, end: s + len }
  })
}

/** Concatenate per-channel parts (`[part][channel]`) into one Float32Array per channel. */
export function concatChannelParts(parts, channels = parts[0]?.length ?? 1) {
  const len = parts.reduce((n, p) => n + (p[0]?.length ?? 0), 0)
  return Array.from({ length: channels }, (_, c) => {
    const out = new Float32Array(len)
    let at = 0
    for (const p of parts) { out.set(p[c], at); at += p[c].length }
    return out
  })
}

/**
 * The voice-profile excerpt (`voiceProfileSpans`) cut from whole decoded
 * channels: what the panel measures, for callers that hold the audio itself
 * (the marketing renderer).
 */
export function voiceProfileExcerpt(channels, sampleRate) {
  const n = channels[0]?.length ?? 0
  const parts = voiceProfileSpans(0, n / sampleRate).map(w => {
    const from = Math.round(w.start * sampleRate)
    const to = Math.min(n, Math.round(w.end * sampleRate))
    return channels.map(ch => ch.subarray(from, to))
  })
  return concatChannelParts(parts, channels.length)
}

/**
 * The peak sample magnitude of a region, in dBFS, WITHOUT rendering it.
 *
 * Mirrors `renderRegionToBuffer`'s segment walk exactly — that function is a
 * straight copy with no per-segment gain, so scanning the same ranges gives the
 * same answer — but tracks a maximum instead of allocating. An hour of audio
 * costs a read of every sample and not one byte of buffer.
 *
 * ⚠ IT MUST SEE THE WHOLE REGION, WHICH IS WHY IT IS NOT A WORKER MEASUREMENT.
 * Every measured parameter here goes through `measureInWorker`, which caps the
 * pass at AUTO_MAKEUP_MAX_ANALYSIS_S anchored at the region's start. That cap
 * is right for a solve that has to sit behind a knob drag, and it is WRONG for
 * a ceiling: on a region longer than the cap the loudest moment is routinely
 * outside the window, and a ceiling set from an excerpt would clamp everything
 * after it — the whole back half of a take limited to a level the front half
 * happened to reach. Cheap enough that it does not need the cap.
 *
 * Returns -Infinity for an empty or silent region, which callers read as
 * "no ceiling to set".
 */
export function regionPeakDb(segments, start, end, sampleRate, channels) {
  return runSteps(regionPeakSteps(segments, start, end, sampleRate, channels))
}

/** Seconds of timeline a whole-file measurement reads between yields (regionAudio.js, STEP READERS). */
export const MEASURE_STEP_S = 10

/**
 * A source's peak cache by id (`{ samplesPerPx, channels: [min0, max0, …] }`),
 * or null. The editor installs its own; with none, every peak is read from
 * the samples.
 */
let sourcePeaks = () => null
export function setSourcePeakLookup(fn) {
  const prev = sourcePeaks
  sourcePeaks = fn ?? (() => null)
  return prev
}

/**
 * An UPPER BOUND on a region's peak, dBFS, from the sources' peak caches
 * alone: no sample is read, so it costs nothing on a file that is on disk.
 * Every cache cell the region touches counts whole, so the bound can be the
 * peak of a sample up to a cell (256 samples) outside the region; a segment
 * whose source has no cache makes it +Infinity ("could be anything").
 * −Infinity for a region of silence.
 *
 * For a search that renders the loudest stretches first and needs to know
 * what a stretch it has not rendered could at most hold.
 */
export function regionPeakBoundDb(segments, start, end, sampleRate, channels) {
  let peak = 0
  for (const seg of segments) {
    const segEnd = seg.outputStart + getSegmentDuration(seg)
    if (segEnd <= start || seg.outputStart >= end) continue
    if (isSilence(seg)) continue
    const overlapStart = Math.max(start, seg.outputStart)
    const overlapEnd = Math.min(end, segEnd)
    const first = Math.floor((seg.sourceStart + (overlapStart - seg.outputStart)) * sampleRate)
    const last = first + Math.ceil((overlapEnd - overlapStart) * sampleRate)
    const cache = sourcePeaks(seg.sourceBufferId)
    const spp = cache?.samplesPerPx
    if (!(spp > 0) || !cache.channels?.length) return Infinity
    const c0 = Math.max(0, Math.floor(first / spp))
    const used = Math.min(channels, cache.channels.length)
    for (let ch = 0; ch < used; ch++) {
      const cells = cache.channels[ch]
      const c1 = Math.ceil(last / spp)
      // The cache stops short of the audio asked for: no bound to give.
      if ((cells.length >> 1) < c1) return Infinity
      for (let i = c0 * 2, to = c1 * 2; i < to; i++) {
        const v = cells[i]
        const a = v < 0 ? -v : v
        if (a > peak) peak = a
      }
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity
}

/**
 * `regionPeakDb` as a step reader: the same walk, each segment's samples
 * taken a stretch at a time, the stretch's span yielded before it is read.
 *
 * ⚠ WHERE THE SOURCE HAS A PEAK CACHE THE SAMPLES ARE NOT READ. The cache
 * holds the least and greatest sample of every `samplesPerPx` (256) samples
 * of the source, exactly, so the largest magnitude over a run of whole cells
 * is in it, and only the part cells at a segment's two ends (under 256
 * samples each) are read. Two hours of stereo is then a scan of 2.7 million
 * numbers already in memory rather than a read of 2.7 GB of samples, mostly
 * from disk, and every makeup measurement asks for it (the ceiling).
 * A cell's min starts at 1 and its max at −1 (peakBuilder.js), so one of the
 * two can be short of the truth only when every sample in the cell is past
 * full scale on one side, and then the other holds the larger magnitude: the
 * greater of |min| and |max| is the cell's peak in every case.
 */
export function* regionPeakSteps(segments, start, end, sampleRate, channels) {
  let peak = 0
  const stretch = Math.max(1, Math.round(MEASURE_STEP_S * sampleRate))
  for (const seg of segments) {
    const dur = getSegmentDuration(seg)
    const segEnd = seg.outputStart + dur
    if (segEnd <= start || seg.outputStart >= end) continue
    if (isSilence(seg)) continue // silence

    const overlapStart = Math.max(start, seg.outputStart)
    const overlapEnd = Math.min(end, segEnd)
    const sourceOffset = seg.sourceStart + (overlapStart - seg.outputStart)
    const sourceSampleStart = Math.floor(sourceOffset * sampleRate)
    const copySamples = Math.floor((overlapEnd - overlapStart) * sampleRate)

    // Sample ranges still to be read, relative to sourceSampleStart: all of it, or the two ends round the cached cells.
    let ranges = [[0, copySamples]]
    const cache = sourcePeaks(seg.sourceBufferId)
    const spp = cache?.samplesPerPx
    if (spp > 0 && cache.channels?.length > 0 && sourceSampleStart >= 0) {
      const c0 = Math.ceil(sourceSampleStart / spp)
      const c1 = Math.floor((sourceSampleStart + copySamples) / spp)
      if (c1 > c0 && cache.channels.every(d => d.length >= c1 * 2)) {
        // A source's last channel stands in for one it lacks, as a read does (sources.js).
        const used = Math.min(channels, cache.channels.length)
        for (let ch = 0; ch < used; ch++) {
          const cells = cache.channels[ch]
          for (let i = c0 * 2, to = c1 * 2; i < to; i++) {
            const v = cells[i]
            const a = v < 0 ? -v : v
            if (a > peak) peak = a
          }
        }
        ranges = [[0, c0 * spp - sourceSampleStart], [c1 * spp - sourceSampleStart, copySamples]]
      }
    }

    for (const [from, to] of ranges) {
      for (let at = from; at < to; at += stretch) {
        const n = Math.min(stretch, to - at)
        yield [[overlapStart + at / sampleRate, overlapStart + (at + n) / sampleRate]]
        for (let ch = 0; ch < channels; ch++) {
          forEachRun(seg.sourceBufferId, ch, sourceSampleStart + at, sourceSampleStart + at + n, (data, a0, a1) => {
            for (let i = a0; i < a1; i++) {
              const v = data[i]
              const a = v < 0 ? -v : v
              if (a > peak) peak = a
            }
          })
        }
      }
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity
}

/**
 * The side-chain drive offset that brings a region to nominal, dB.
 *
 * ⚠ IT MUST SEE THE WHOLE FILE, AND FOR A DIFFERENT REASON THAN `regionPeakDb`.
 * The ceiling needs the whole region because the loudest moment can be
 * anywhere; alignment needs it because a per-selection offset would make the
 * plugin a different compressor on every selection. Compress a phrase, then
 * compress the paragraph containing it, and the phrase would come out
 * differently the second time — the same edit applied twice, disagreeing with
 * itself. Callers pass 0..totalDuration REGARDLESS of the selection, and that
 * is the one thing about this function a caller can get wrong.
 *
 * Mirrors `regionPeakDb`'s segment walk, with two differences that matter:
 * blocks are indexed in OUTPUT time so they stay aligned across segment
 * boundaries, and samples covered by no segment (silence segments, gaps)
 * contribute zero energy rather than being skipped — a block half silence and
 * half programme has to read as half as loud, or the gate sees the wrong level
 * exactly where an edit put a cut.
 *
 * Returns 0 for an empty or silent region, which is "no offset", not "unknown".
 */
export function regionAlignDb(segments, start, end, sampleRate, channels) {
  return runSteps(regionAlignSteps(segments, start, end, sampleRate, channels))
}

/** `regionAlignDb` as a step reader: a stretch of blocks yielded, then measured. */
export function* regionAlignSteps(segments, start, end, sampleRate, channels) {
  const full = Math.max(1, Math.round(sampleRate * ALIGN_BLOCK_MS / 1000))
  const total = Math.floor((end - start) * sampleRate)
  if (total < 1) return 0
  // ⚠ THE SHORT-REGION FALLBACK MUST MATCH `gatedRmsOfChannels`, and it did not.
  // This returned 0 — "no offset" — for anything under one block while the
  // materialised path fell back to measuring the whole thing as a single block,
  // so the two contracts disagreed for every valid short region. Worse, the
  // test suite PINNED the disagreement: `regionAlign.test.js` asserted the 0 and
  // `inputAlign.test.js` asserted the fallback, so the "two paths agree" claim
  // was tested everywhere except where it was false.
  const block = total >= full ? full : total
  const nBlocks = Math.floor(total / block)
  if (nBlocks < 1) return 0

  const blockRms = new Float64Array(nBlocks)
  // One block's worth of the MONO SUM, reused. Channels have to be summed per
  // sample before squaring — the kernel taps `(L + R) / nChannels`, so opposed
  // content cancels — which is why this accumulates a scratch block rather than
  // adding each channel's energy independently as an earlier version did.
  const mono = new Float64Array(block)

  const perStep = Math.max(1, Math.round(MEASURE_STEP_S * sampleRate / block))
  for (let b = 0; b < nBlocks; b++) {
    if (b % perStep === 0) {
      yield [[start + (b * block) / sampleRate, start + (Math.min(nBlocks, b + perStep) * block) / sampleRate]]
    }
    mono.fill(0)
    const blockStart = b * block
    const blockEnd = blockStart + block
    // Seconds spanned by this block on the region's own timeline.
    const tStart = start + blockStart / sampleRate
    const tEnd = start + blockEnd / sampleRate

    for (const seg of segments) {
      const dur = getSegmentDuration(seg)
      const segEnd = seg.outputStart + dur
      if (segEnd <= tStart || seg.outputStart >= tEnd) continue
      if (isSilence(seg)) continue // silence: contributes zero

      const overlapStart = Math.max(tStart, seg.outputStart)
      const overlapEnd = Math.min(tEnd, segEnd)
      const sourceOffset = seg.sourceStart + (overlapStart - seg.outputStart)
      const sourceSampleStart = Math.floor(sourceOffset * sampleRate)
      const copySamples = Math.floor((overlapEnd - overlapStart) * sampleRate)
      // Where this overlap lands inside the block.
      const outBase = Math.floor((overlapStart - start) * sampleRate) - blockStart

      for (let ch = 0; ch < channels; ch++) {
        forEachRun(seg.sourceBufferId, ch, sourceSampleStart, sourceSampleStart + copySamples, (data, from, to, srcAt) => {
          const shift = outBase + (srcAt - sourceSampleStart) - from
          for (let i = from; i < to; i++) {
            const at = shift + i
            if (at < 0 || at >= block) continue
            mono[at] += data[i]
          }
        })
      }
    }

    let sum = 0
    for (let i = 0; i < block; i++) {
      const v = mono[i] / channels
      sum += v * v
    }
    blockRms[b] = Math.sqrt(sum / block)
  }

  const gated = gatedRmsFromBlocks(blockRms)
  if (gated > 0) return alignDbForRms(gated)
  // Everything gated out — silence, or a region with no programme in it. Same
  // fallback the materialised path takes.
  let sum = 0
  for (let b = 0; b < nBlocks; b++) sum += blockRms[b] * blockRms[b]
  return alignDbForRms(Math.sqrt(sum / nBlocks))
}

/**
 * Was the whole region analysed, or only the worker's capped window?
 *
 * ⚠ THE CEILING'S KNEE IS ONLY TRUSTWORTHY WHEN THE ANSWER IS YES, and the
 * first version of this shipped without the check on a reasoning that was
 * wrong. The argument was that the span mismatch is safe because a whole-region
 * ceiling can only be HIGHER than the window's, making the true overshoot
 * smaller and the knee merely too wide. That is true of the CEILING and says
 * nothing about the other half: the knee is sized from the window's OUTPUT peak
 * as well, the compressor is stateful, and a transient outside the window can
 * overshoot by more than anything inside it. The subtraction can then return a
 * zero or near-zero width and hard-clamp material nobody measured.
 *
 * It never breaks the guarantee — `softCeiling` still bounds the output — so
 * the cost is a hard corner where a soft one was intended, which is precisely
 * what the knee exists to avoid.
 *
 * So: full region measured, use the measured width; capped window, fall back to
 * the conservative fixed one. Long selections keep exactly the behaviour they
 * have always had, and the recovery applies where it can be justified.
 */
export function analysedWholeRegion(start, end) {
  const { start: aStart, end: aEnd } = analysisWindow(start, end)
  return aStart <= start && aEnd >= end
}
