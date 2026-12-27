/**
 * Phrase detection: where the audio speaks and where it is silent.
 *
 * This is Cool Edit Pro 2.0's silence detector, and the contract is copied
 * from the manual rather than invented (pp. 73 and 76):
 *
 *   Audio is "silence" when: signal is below  S dB for more than  Ts ms
 *   Audio is "valid"   when: signal is above  V dB for more than  Tv ms
 *
 * ⚠ ONE DETECTOR, TWO FEATURES, AND THAT IS COOL EDIT'S OWN DESIGN, not our
 * economy: the Auto-Cue Settings dialog (p. 76) and the Delete Silence dialog
 * (p. 73) show the SAME four fields and the same Find Levels button. So this
 * module is written to serve both — Auto-Cue reads the phrases, Delete Silence
 * will read the gaps between them (`gapsBetween`) — and neither owns it.
 *
 * ⚠ THE TWO THRESHOLDS ARE A SCHMITT TRIGGER, not one threshold measured
 * twice. Speech crossing a single level flickers at every syllable edge, which
 * is why the manual's own advice is about the DURATIONS: "Use higher values in
 * the seconds box to keep groups of words together" and "use higher values for
 * the second box to ignore short periods of undesired audio (like clicks,
 * static, or other noise)". The band between S and V is deliberately inert —
 * audio in it neither opens a phrase nor closes one.
 *
 * Pure functions on Float32Array channels — no Web Audio, so they test in Node
 * and run on the worker.
 */

/**
 * Cool Edit's defaults (p. 76).
 *
 * ⚠ `silenceDb` IS OURS, NOT THE MANUAL'S. Every other figure here was read
 * from the dialog; the silence level is the one value the scan's OCR renders
 * as garbage ("Signal is below |B dB"), in both dialogs. The manual's guidance
 * brackets it — "For very quiet, high-quality audio, the dB value will be
 * lower (like -60 dB). For noisier audio, the value may be much higher (such
 * as -30 dB)" — so −48 sits mid-bracket and below `validDb`, which is the
 * ordering the trigger needs. It is a starting point, not a reading: Find
 * Levels is the answer for any particular file.
 */
export const PHRASE_DEFAULTS = {
  silenceDb: -48,
  silenceMs: 140,
  validDb: -34,
  validMs: 25,
}

/** The ranges the panel's fields accept. */
export const PHRASE_LIMITS = {
  silenceDb: { min: -90, max: 0 },
  silenceMs: { min: 10, max: 5000 },
  validDb: { min: -90, max: 0 },
  validMs: { min: 0, max: 1000 },
}

/**
 * The envelope's resolution, milliseconds.
 *
 * 5 ms divides both of the manual's defaults evenly (25 and 140), and is short
 * enough that the shorter qualifier is still five blocks of evidence rather
 * than one. A phrase edge therefore lands on a 5 ms grid — finer than it
 * sounds, and the callers snap to zero crossings afterwards anyway.
 */
export const PHRASE_BLOCK_MS = 5

/** Find Levels puts silence this far above the measured noise floor. */
export const FIND_SILENCE_MARGIN_DB = 6
/** Find Levels puts the valid level this far below the measured speech level. */
export const FIND_VALID_BELOW_SPEECH_DB = 14
/** Find Levels keeps at least this much hysteresis between the two. */
export const FIND_MIN_BAND_DB = 6

const SILENT_DB = -Infinity

const clamp = (v, { min, max }) => Math.min(max, Math.max(min, v))

/** Settings with every field present, in range, and numeric. */
export function normalizePhraseSettings(settings = {}) {
  const out = { ...PHRASE_DEFAULTS }
  for (const key of Object.keys(PHRASE_DEFAULTS)) {
    const v = Number(settings[key])
    if (Number.isFinite(v)) out[key] = clamp(v, PHRASE_LIMITS[key])
  }
  return out
}

/**
 * Per-block level in dBFS, one reading every `blockMs`.
 *
 * ⚠ THE LOUDEST CHANNEL, NOT THEIR MEAN. The thresholds are dBFS values the
 * user reads off the waveform, which draws each channel's own peaks, so a
 * phrase present on one side only must read at its real level and not 3 dB
 * down. On the mono files this feature is for, the two are identical.
 */
export function phraseEnvelopeDb(channelData, sampleRate, blockMs = PHRASE_BLOCK_MS) {
  const blockN = blockSamples(sampleRate, blockMs)
  const length = channelData[0]?.length ?? 0
  const blocks = Math.ceil(length / blockN)
  const out = new Float32Array(blocks)
  for (let b = 0; b < blocks; b++) {
    const from = b * blockN
    const to = Math.min(length, from + blockN)
    let loudest = 0
    for (const ch of channelData) {
      let sum = 0
      for (let i = from; i < to; i++) sum += ch[i] * ch[i]
      const power = sum / (to - from)
      if (power > loudest) loudest = power
    }
    out[b] = loudest > 0 ? 10 * Math.log10(loudest) : SILENT_DB
  }
  return out
}

/**
 * The envelope's block, in whole samples.
 *
 * ⚠ A BLOCK IS NOT `blockMs` LONG, AND TIMES MUST BE COMPUTED FROM THIS.
 * Rounding to whole samples leaves the block a little off the nominal figure:
 * at 44.1 kHz round(0.005 × 44100) is 221 samples, which is 5.0113 ms, not 5.
 * Converting a block index to seconds with `blockMs / 1000` therefore reads
 * 0.226 % EARLY — 2.3 ms a second, ~41 ms at 18 s, about 1.4 s over a
 * ten-minute chapter. Found in the browser, where the editor's context ran at
 * 44.1 kHz and resampled a 48 kHz file on decode; the Node tests at 48 kHz
 * could never show it, because 0.005 × 48000 is exactly 240.
 *
 * ⚠ THE DURATION QUALIFIERS ARE ONLY ACCURATE TO ±1 BLOCK (±5 ms), whatever
 * the rate, and no arithmetic here fixes that: a burst that does not start on
 * a block boundary leaves partial blocks at both ends, and a partial block's
 * RMS still clears a threshold 20 dB below the signal. So a 20 ms click can
 * pass a 25 ms "valid" setting when it falls across the grid, and the same
 * click aligned does not. The manual treats these as coarse controls for the
 * same reason — it warns that "above 200 ms, short words may be skipped"
 * rather than quoting a precision.
 */
function blockSamples(sampleRate, blockMs = PHRASE_BLOCK_MS) {
  return Math.max(1, Math.round((blockMs / 1000) * sampleRate))
}

/** A duration in milliseconds as a whole number of envelope blocks, at least one. */
function blocksFor(ms, blockS) {
  return Math.max(1, Math.ceil(ms / 1000 / blockS))
}

/**
 * The spans of `channelData` that hold audio, in seconds from its start.
 *
 * ⚠ BOTH EDGES ARE BACK-DATED, and this is the whole correctness of the thing.
 * A phrase is confirmed only once the signal has held above V for Tv — but it
 * BEGAN where it first rose, Tv earlier, so the start is the first block of
 * that run and not the block that confirmed it. The end is the mirror image:
 * the phrase closes where the level fell below S, not 140 ms later when the
 * fall is confirmed. Reported at the confirming block instead, every phrase
 * would lose the attack of its first word and carry the manual's full silence
 * duration as a tail — on the defaults, 25 ms off the front and 140 ms of dead
 * air on the end of every range.
 *
 * @returns {{start: number, end: number}[]} non-overlapping, in order
 */
export function findPhrases(channelData, sampleRate, settings = {}) {
  const env = phraseEnvelopeDb(channelData, sampleRate, PHRASE_BLOCK_MS)
  return findPhrasesInEnvelope(env, channelData[0]?.length ?? 0, sampleRate, settings)
}

/**
 * `findPhrases` from the envelope alone (`phraseEnvelopeDb`, or the one
 * `createPhraseEnvelope` builds a window at a time) and the region's length
 * in frames.
 */
export function findPhrasesInEnvelope(env, length, sampleRate, settings = {}) {
  const s = normalizePhraseSettings(settings)
  const blockMs = PHRASE_BLOCK_MS
  // The block's REAL length, not its nominal one — see blockSamples.
  const blockS = blockSamples(sampleRate, blockMs) / sampleRate
  const needValid = blocksFor(s.validMs, blockS)
  const needSilence = blocksFor(s.silenceMs, blockS)
  const totalS = length / sampleRate

  const phrases = []
  let inPhrase = false
  let runFrom = -1   // first block of the current qualifying run
  let runLen = 0
  let phraseStart = 0

  for (let b = 0; b < env.length; b++) {
    if (!inPhrase) {
      // Hunting for audio: a run above V, strictly consecutive.
      if (env[b] > s.validDb) {
        if (runLen === 0) runFrom = b
        runLen++
        if (runLen >= needValid) {
          inPhrase = true
          phraseStart = runFrom * blockS   // back-dated to where it rose
          runLen = 0
          runFrom = -1
        }
      } else {
        runLen = 0
      }
    } else {
      // In a phrase: a run below S ends it.
      if (env[b] < s.silenceDb) {
        if (runLen === 0) runFrom = b
        runLen++
        if (runLen >= needSilence) {
          phrases.push({ start: phraseStart, end: runFrom * blockS })
          inPhrase = false
          runLen = 0
          runFrom = -1
        }
      } else {
        runLen = 0
      }
    }
  }

  // A phrase still open at the end of the audio closes there — or, if it was
  // already falling quiet, where it fell, so trailing silence too short to
  // confirm is still not called speech.
  if (inPhrase) {
    const end = runLen > 0 ? runFrom * blockS : totalS
    if (end > phraseStart) phrases.push({ start: phraseStart, end })
  }
  return phrases.map(p => ({ start: p.start, end: Math.min(p.end, totalS) }))
}

/**
 * The silences between `phrases` across a span of `totalS` — Delete Silence's
 * half of the same scan. Leading and trailing silence are included.
 */
export function gapsBetween(phrases, totalS) {
  const gaps = []
  let at = 0
  for (const p of phrases) {
    if (p.start > at) gaps.push({ start: at, end: p.start })
    at = Math.max(at, p.end)
  }
  if (totalS > at) gaps.push({ start: at, end: totalS })
  return gaps
}

/**
 * Cool Edit's "Adjust Selection to Phrase" (p. 76): the selection pulled
 * inward past leading and trailing silence, "Nothing is added to the Cue List".
 *
 * With several phrases in the selection it spans all of them — the manual's
 * wording is "ignoring any silence before and after the audio", which is the
 * outside of the audio, not the pauses within it. Returns null when the
 * selection holds no audio at all, so the caller can say so rather than
 * collapsing the selection to nothing.
 */
export function phraseBounds(phrases) {
  if (!phrases.length) return null
  return { start: phrases[0].start, end: phrases[phrases.length - 1].end }
}

/**
 * Cool Edit's Find Levels (pp. 74, 77): "scan the waveform (or a highlighted
 * section) to have Cool Edit Pro automatically determine a good starting point
 * for signal levels."
 *
 * The two ends come from two different measurements, because they answer two
 * different questions: silence is set off the file's own NOISE FLOOR (the
 * quietest half second, `measureStatistics`), and valid off its SPEECH level.
 * A single statistic cannot place both.
 *
 * ⚠ REASONED FROM THE MANUAL'S GUIDANCE, NOT FITTED. The margins below are
 * chosen so the floor itself reads as silence and a held vowel reads as valid;
 * they have not been checked against a corpus of narration. The manual is
 * equally plain that the scan is a starting point and expects correction:
 * "if words or phrases are being chopped off - try lowering the signal level
 * values. Increase the signal level values if not enough silence is being
 * removed."
 *
 * @param stats a `measureStatistics` result
 * @returns {{silenceDb: number, validDb: number, unclear: boolean} | null}
 */
export function suggestLevels(stats) {
  if (!stats) return null
  const floor = stats.noiseFloorDb
  const speech = stats.rmsDb
  if (!Number.isFinite(floor) || !Number.isFinite(speech)) return null

  let silenceDb = floor + FIND_SILENCE_MARGIN_DB
  let validDb = speech - FIND_VALID_BELOW_SPEECH_DB

  // The trigger needs V above S with room between. On a file whose pauses are
  // nearly as loud as its speech the two suggestions cross, so they are pushed
  // apart around their midpoint rather than one being clamped to the other —
  // clamping would silently hand back a detector with no hysteresis at all.
  if (validDb - silenceDb < FIND_MIN_BAND_DB) {
    const mid = (validDb + silenceDb) / 2
    silenceDb = mid - FIND_MIN_BAND_DB / 2
    validDb = mid + FIND_MIN_BAND_DB / 2
  }

  return {
    silenceDb: clamp(Math.round(silenceDb), PHRASE_LIMITS.silenceDb),
    validDb: clamp(Math.round(validDb), PHRASE_LIMITS.validDb),
    // measureStatistics' own verdict that it never found a real pause: the
    // quietest half second was within NOISE_CLEAR_GAP_DB of the overall RMS,
    // so it is probably the voice and these levels are a guess on a guess.
    unclear: !!stats.noiseFloorUnclear,
  }
}

/**
 * `phraseEnvelopeDb` for audio that arrives a window at a time (a region too
 * long to hold): `push` each window's channels in order, `finish()` for
 * `{ env, length }`, the same readings exactly. One float per 5 ms block is
 * kept, 2.9 MB an hour.
 */
export function createPhraseEnvelope(sampleRate, channelCount, blockMs = PHRASE_BLOCK_MS) {
  const chans = Math.max(1, channelCount | 0)
  const blockN = blockSamples(sampleRate, blockMs)
  const sums = new Float64Array(chans)
  const out = []
  let length = 0
  let inBlock = 0

  function close() {
    let loudest = 0
    for (let c = 0; c < chans; c++) {
      const power = sums[c] / inBlock
      if (power > loudest) loudest = power
      sums[c] = 0
    }
    out.push(loudest > 0 ? 10 * Math.log10(loudest) : SILENT_DB)
    inBlock = 0
  }

  function push(channelData) {
    const len = channelData?.[0]?.length ?? 0
    let at = 0
    while (at < len) {
      const take = Math.min(len - at, blockN - inBlock)
      for (let c = 0; c < chans; c++) {
        const ch = channelData[c] ?? channelData[channelData.length - 1]
        let sum = sums[c]
        for (let i = at; i < at + take; i++) sum += ch[i] * ch[i]
        sums[c] = sum
      }
      at += take
      inBlock += take
      if (inBlock === blockN) close()
    }
    length += len
  }

  function finish() {
    if (inBlock > 0) close()
    return { env: Float32Array.from(out), length }
  }

  return { push, finish }
}
