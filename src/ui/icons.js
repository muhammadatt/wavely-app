/**
 * Icon paths, in one place.
 *
 * Every icon in the app used to be either an inline <svg> or a raw path string
 * `v-html`'d from whichever component happened to need it, which meant the same
 * glyph was redrawn slightly differently in three files. These are the inner
 * contents of a 24x24 stroked viewBox; render them through Icon.vue.
 */
export const ICONS = {
  // Categories — these carry the toolbar at 15px, so each is kept to three or
  // four strokes and chosen to be unmistakable from the other three at a glance.
  //
  // Split: a dashed cut line with the halves moving apart. The old glyph was a
  // line with chevrons above and below, which read as "expand vertically".
  // Markers: two pennants on a baseline — the shape the waveform draws.
  markers: '<path d="M6 21V4h9l-2 3 2 3H6"/><path d="M18 21V9h3"/>',
  // Slice export: a tray with an arrow coming out of it. Distinct from
  // `split` (which cuts) and `markers` (which places): this hands files over.
  export: '<path d="M12 3v11"/><path d="M8.5 10.5L12 14l3.5-3.5"/><path d="M4 16v3a2 2 0 002 2h12a2 2 0 002-2v-3"/>',
  split: '<path d="M12 3v3M12 10.5v3M12 18v3"/><path d="M7.5 8.5L4 12l3.5 3.5"/><path d="M16.5 8.5L20 12l-3.5 3.5"/>',
  // Edit: pencil. Kept, but `trim` no longer duplicates it (see below).
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  // Effects: channel faders. The old concentric arcs read as wifi/broadcast;
  // faders say "parameters you move", which is what every effect window is.
  effects: '<path d="M5 21v-6M5 11V3M12 21v-9M12 8V3M19 21v-4M19 13V3"/><path d="M2.5 15h5M9.5 12h5M16.5 17h5"/>',
  // Master: a VU-style gauge. The old glyph was a star, which reads as
  // "favourite" everywhere else in software, not "final, measured output".
  // Dynamics: a compressor's transfer curve — 1:1 up to the knee, then bent
  // over, with the uncompressed line dashed above it.
  dynamics: '<path d="M3 21h18M3 21V3" opacity=".45"/><path d="M3 21l9-9 9-4"/><path d="M12 12l8-8" stroke-dasharray="2 2" opacity=".45"/>',
  // Clean: a sparkle — the problem removed, not the tool that removes it.
  clean: '<path d="M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8z"/><path d="M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8z"/>',
  master: '<path d="M3.5 18a9 9 0 1117 0"/><path d="M12 18l4.5-5"/><circle cx="12" cy="18" r="1.3"/>',

  // The toolbar's category icons, design 1a "Studio objects" (owner, November
  // 2026; docs/design/toolbar-icons/): each is the tool itself. Separate keys
  // from the operation icons they replaced on the toolbar (copy, loudness,
  // dynamics, eq, clean, master), which operations still use. The Chain
  // button keeps `chain`.
  catEdit: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>',
  catLevel: '<path d="M12 3v8M12 17v4"/><rect x="8" y="11" width="8" height="6" rx="1.5"/>',
  catDynamics: '<path d="M12 3v6M9 6l3 3 3-3M12 21v-6M9 18l3-3 3 3M4 12h16"/>',
  catTone: '<path d="M3 18h3c3 0 3-12 6-12s3 12 6 12h3"/>',
  catFix: '<path d="M4 20 15 9M17 3v4M15 5h4M20 11v3M18.5 12.5h3"/>',
  catMaster: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-5"/>',

  // Edit operations
  // Trim: crop marks. Was a byte-identical copy of the `edit` pencil, so the
  // category and its first row drew the same glyph.
  trim: '<path d="M6 2v14a2 2 0 002 2h14"/><path d="M18 22V8a2 2 0 00-2-2H2"/>',
  // A waveform with a gap opened in it.
  insertSilence: '<path d="M2.5 9.5v5M6 6v12M18 6v12M21.5 9.5v5M12 9v6M9 12h6"/>',
  // A wave between two selection edges.
  selectionEdges: '<path d="M4 4v16M20 4v16"/><path d="M4 12c2.7-7 5.3-7 8 0s5.3 7 8 0"/>',
  reverse: '<path d="M11 6 4 12l7 6V6ZM20 6l-7 6 7 6V6Z"/>',
  // The two channels crossing over.
  channelMixer: '<path d="M3 7h4c5 0 5 10 10 10h4M3 17h4c5 0 5-10 10-10h4"/>',
  invert: '<path d="M3 12h18M3 12c2.5-9 6.5-9 9 0"/><path d="M12 12c2.5 9 6.5 9 9 0"/>',
  // Two channels joining into one.
  mono: '<path d="M3 6h4c4 0 4 6 8 6h6M3 18h4c4 0 4-6 8-6"/><path d="m18 9 3 3-3 3"/>',
  silence: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>',
  fade: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  volume: '<rect x="3" y="8" width="18" height="8" rx="2"/><line x1="12" y1="2" x2="12" y2="8"/><line x1="12" y1="16" x2="12" y2="22"/>',

  // Clipboard verbs
  cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>',
  paste: '<path d="M16 4h2a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>',
  pasteToNew: '<path d="M8 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2"/><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M12 10v6M9 13h6"/>',
  mixPaste: '<path d="M8 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2"/><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M8 11h8M8 15h8"/>',
  clipboards: '<path d="M15 5h2a2 2 0 0 1 2 2v9M8 9H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2"/><rect x="7" y="7" width="5" height="4" rx="1"/><path d="M8 4a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v2"/>',
  selectAll: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>',
  deselect: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="m9.5 9.5 5 5"/><path d="m14.5 9.5-5 5"/>',

  // Effects
  normalize: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  // Bars under a target line — the loudness normalizer aims a measurement at a
  // number, which the peak normalizer's waveform glyph does not say.
  loudness: '<line x1="3" y1="8" x2="21" y2="8"/><line x1="6" y1="15" x2="6" y2="20"/><line x1="10" y1="12" x2="10" y2="20"/><line x1="14" y1="16" x2="14" y2="20"/><line x1="18" y1="13" x2="18" y2="20"/>',
  // Phrases at uneven levels being brought onto one line — the leveler's whole
  // job in one glyph, and deliberately unlike `normalize`, which moves the file
  // as a single block rather than phrase by phrase, or `loudness`, which aims
  // the whole selection at a number.
  autolevel: '<path d="M2 7h4M8 15h4M14 10h3M19 17h3"/><path d="M2 12h20" stroke-dasharray="2.5 2.5" opacity=".5"/><path d="M4 7v3M10 15v-3M15.5 10v2M20.5 17v-5" opacity=".55"/>',
  opto: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  fet: '<polyline points="13 2 4 14 11 14 10 22 20 10 13 10 13 2"/>',
  // Scheps Parallel: one signal splitting into two paths and summing back — the
  // lower path carrying a compressed (flattened) copy. Says "parallel", which
  // is the thing being offered; the Pultec stages inside it are mechanism.
  parallel: '<path d="M2 12h3"/><path d="M5 12c2 0 2-6 4-6h9"/><path d="M5 12c2 0 2 6 4 6h9"/><path d="M18 6c2 0 2 6 4 6"/><path d="M18 18c2 0 2-6 4-6"/><circle cx="5" cy="12" r="1.2"/><circle cx="22" cy="12" r="1.2"/>',
  // Tube saturation: light-bulb silhouette to suggest analog tube glow.
  saturation: '<path d="M12 3a6 6 0 00-3.6 10.8c1 .8 1.6 1.8 1.8 3.2h3.6c.2-1.4.8-2.4 1.8-3.2A6 6 0 0012 3z"/><path d="M9 17h6"/><path d="M9.5 20h5"/><path d="M10 11l2 2 2-2"/>',
  // A rising shelf: flat, then a gentle knee up to a plateau — the air curve.
  air: '<path d="M2 17c5 0 8 0 11-5s5-5 9-5"/><path d="M2 21h20" opacity=".35"/>',
  // EQ: an equalisation curve with its band handles on it — a dip and a lift,
  // with the two nodes you would drag. Deliberately not faders, which is the
  // `effects` category glyph, and not a flat spectrum, which is `resonance`.
  eq: '<path d="M2 15c3 0 4-6 7-6s3.5 5 6.5 5S19 9 22 9"/><circle cx="9" cy="9" r="2"/><circle cx="18.5" cy="10.2" r="2"/>',
  // VoiceRx: the EQ curve read as a diagnosis — a waveform with a stethoscope
  // head resting on it. Says "listening to a voice", which is the promise the
  // mode has to keep.
  voicerx: '<path d="M3 11c1.5 0 2-4 3.5-4S8 15 9.5 15s2-6 3.5-6"/><path d="M17 4v4a3 3 0 006 0V4" opacity=".55"/><circle cx="20" cy="15" r="3"/><path d="M20 11v1"/>',
  // Resonance: a spectrum with one peak protruding, and the cut being taken
  // out of it — a narrow notch pushed down onto the spike.
  resonance: '<path d="M2 18c3 0 3.5-3 5-3s2 3 4 3"/><path d="M11 18c1-6 2-12 4-12s3 6 4 12"/><path d="M19 18c1 0 1.5-2 3-2"/><path d="M15 3v6" stroke-dasharray="2 2" opacity=".5"/>',
  // Hum: a steady sine with a notch taken out of its middle — the mains tone
  // and the cut being placed on it.
  // A word, then its tail dying away.
  reverb: '<path d="M4 6v12M9 8.5v7M13.5 10v4M18 11v2M21.5 11.5v1"/>',
  noise: '<path d="M12 2a3 3 0 013 3v7a3 3 0 01-6 0V5a3 3 0 013-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v3M8 23h8"/>',
  hum: '<path d="M2 12c1.5-4 3-4 4.5 0s3 4 4.5 0"/><path d="M13 12c1.5-4 3-4 4.5 0s3 4 4.5 0" opacity=".35"/><path d="M12 4v16" stroke-dasharray="2 2"/>',
  // De-esser: a sibilant burst with a bracket clamping its top — the ceiling
  // being placed on the peak, which is exactly what the control does.
  // De-Esser: a flat line whose top end dips on a shelf, with the undipped
  // line ghosted above it — the shelf giving way, not a notch or a clamp.
  softener: '<path d="M2 9h10c3 0 5 6 10 6"/><path d="M12 9h10" stroke-dasharray="2.5 2.5" opacity=".45"/>',
  // HF limiter: a line that rises into the top end and is flattened against a
  // ceiling there — the shelf's ceiling, drawn where it acts.
  // Tape: two reels and the tape running between them.
  tape: '<circle cx="7" cy="11" r="4"/><circle cx="17" cy="11" r="4"/><circle cx="7" cy="11" r="1"/><circle cx="17" cy="11" r="1"/><path d="M4 18h16"/>',
  hflimiter: '<path d="M2 16h8c3 0 4-8 7-8h5"/><path d="M12 8h10" stroke-dasharray="2.5 2.5" opacity=".45"/>',
  // Plosive: a waveform with one big low swell — the thump — and a dashed
  // ceiling over it where it is taken down.
  plosive: '<path d="M2 13h3c1.5 0 2-1 3-1s1.5 6 4 6 2.5-11 5-11 1.5 6 3 6h2"/><path d="M11 9h11" stroke-dasharray="2.5 2.5" opacity=".45"/>',
  deesser: '<path d="M3 16c2 0 2.5-6 4.5-6S10 16 12 16s2.5-8 4.5-8S19 16 21 16"/><path d="M5 5h14" stroke-dasharray="3 2"/><path d="M5 4v2M19 4v2"/>',
  // Soft clipper: a waveform peak flattened against a ceiling line — the one
  // thing this stage does, drawn literally rather than as an abstract knob.
  clipper: '<path d="M2 12h3l2-7 3 14 3-11 2 7h3"/><path d="M3 6h18" stroke-dasharray="2.5 2.5"/>',
  // Waveform, flat stretch, waveform — the gap being targeted. Was a second
  // copy of the `cut` scissors, which is the clipboard verb's glyph.
  // Analysis: an FFT trace over a baseline — a spectrum, not a waveform. Drawn
  // with a tall narrow peak so it is not mistaken for `eq`, whose curve is
  // smooth and centred.
  spectrum: '<path d="M3 20V9M6.5 20v-5M10 20V4M13.5 20v-8M17 20V7M20.5 20v-4"/><path d="M2 22h20" opacity=".35"/>',
  // Spectral view: bands of frequency over time.
  spectral: '<path d="M3 6h4M9 6h6M17 6h4" opacity=".45"/><path d="M3 12h7M12 12h3M17 12h4" opacity=".7"/><path d="M3 18h18"/>',
  // Statistics: a list of readings, one value marked per line.
  statistics: '<path d="M4 6h9M4 12h9M4 18h9"/><path d="M17 6h3M17 12h3M17 18h3" opacity=".55"/>',
  // Plugin chain: three units in series joined by the signal line.
  chain: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',

  // Presets — keyed by preset id so PresetsPanel can look them up directly
  acx_audiobook: '<path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/>',
  podcast_ready: '<path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>',
  voice_ready: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M15.54 8.46a5 5 0 010 7.07"/>',
  general_clean: '<path d="M12 2l2.4 7.2H22l-6 4.8 2.4 7.2L12 16l-6.4 5.2 2.4-7.2-6-4.8h7.6z"/>',
  noise_eraser: '<path d="M3 6h18"/><path d="M3 12h18"/><path d="M3 18h18"/><path d="M19 2l-7 7M5 22l7-7" stroke-width="2.5"/>',

  // Transport
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',

  // History
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 010 10h-4"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 000 10h4"/>',

  // UI
  check: '<polyline points="20 6 9 17 4 12"/>',
  // Offline processes: rendered once, not heard live.
  offline: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
  chevronUp: '<polyline points="18 15 12 9 6 15"/>',
  moreHorizontal: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  pencil: '<path d="M17 3a2.85 2.85 0 014 4L7.5 20.5 2 22l1.5-5.5z"/>',
  save: '<path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
  saveAs: '<path d="M10 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v3"/><polyline points="7 3 7 8 15 8"/><path d="M19.4 14.6a1.9 1.9 0 012.7 2.7L17 22.4l-3.4.6.6-3.4z"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  // Head and shoulders: the account button's stand-in for "Sign in" on a phone.
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>',
  window: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/>',
  // Three strokes, like every other glyph here: ring, hook, dot. The dot is a
  // zero-length line so the round cap draws it — a filled circle would be the
  // only fill in a set that is stroked throughout.
  help: '<circle cx="12" cy="12" r="9.5"/><path d="M9.2 9.3a2.9 2.9 0 015.7.7c0 1.9-2.9 2.5-2.9 4.2"/><line x1="12" y1="17.4" x2="12" y2="17.4"/>',

  // Harmonics: a partial series — evenly spaced lines of falling height over a
  // baseline, which is what a harmonic stack looks like on any spectrum anyone
  // has seen. EVENLY SPACED IS THE POINT: harmonics are integer multiples, and a
  // comb at equal spacing is exactly the mask this toggles. Lines that crowded
  // together would draw the same series on a LOG axis, which is what the plot
  // shows — but as a glyph it reads as "getting faster", not "harmonics".
  //
  // Falling height because the fundamental is loudest; a flat comb reads as a
  // grid or a barcode. Five partials rather than three or four: three is too few
  // to establish a pattern, and beyond five they merge at 15 px.
  harmonics: '<line x1="3" y1="20" x2="21" y2="20"/><line x1="4.5" y1="20" x2="4.5" y2="4"/><line x1="8.6" y1="20" x2="8.6" y2="8"/><line x1="12.7" y1="20" x2="12.7" y2="11"/><line x1="16.8" y1="20" x2="16.8" y2="13.5"/><line x1="20.9" y1="20" x2="20.9" y2="15.5"/>',
}

export function getIcon(name) {
  return ICONS[name] ?? ''
}
