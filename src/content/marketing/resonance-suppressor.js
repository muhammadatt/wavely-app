export default {
  eyebrow: 'Dynamic resonance suppressor',
  headline: 'Smooth away harsh, ringing frequencies — automatically.',
  pitch: [
    'Nasal honks, boxy tones and harsh edges turned down only while they ring, so the voice comes out smooth, balanced and natural.',
  ],
  description: 'Dynamic resonance suppression in your browser: smooth out harsh, nasal and boxy frequencies only while they ring, and keep the voice natural. Free.',
  overviewTitle: 'Smooth, balanced, natural',
  overview: [
    'Some voices and rooms have a note that rings: a nasal honk, a boxy tone, a harsh edge that appears on certain words. An EQ cut fixes those words and hollows out the rest. Dynamic resonance suppression finds the ringing frequencies and turns each down only while it rings, so the voice sounds smooth, balanced and natural.',
    'Reso Tame does it frequency by frequency in real time and shows every cut as it happens. Threshold and Depth set how much, Sharp sets how narrowly it works, and Mix blends the original back for a subtler touch.',
  ],
  features: [
    { title: 'Smooth, balanced voice', text: 'harsh edges gone, character kept' },
    { title: 'Harshness tamed', text: 'piercing notes turned down only while they ring' },
    { title: 'Nasal and boxy tones', text: 'room and voice resonances smoothed out' },
    { title: 'Nothing hollowed out', text: 'no fixed cut dulling the words that were fine' },
    { title: 'Frequency by frequency', text: 'every resonance handled on its own' },
    { title: 'See every cut', text: 'a live display of what it is doing' },
    { title: 'Focus', text: 'aim it at the region that needs help' },
    { title: 'Sharp and depth', text: 'from broad and gentle to narrow and firm' },
    { title: 'Attack and release', text: 'quick and precise or smooth and slow' },
    { title: 'Mix and delta', text: 'blend it in, or hear only what it removes' },
    { title: 'Free in your browser', text: 'no plugin to buy, no DAW, nothing to install' },
  ],
  samples: [
    {
      id: 'voice',
      title: 'Nasal female narration',
      text: 'The harsh and nasal moments smooth out; the voice keeps its tone everywhere else.',
      settings: {
        attack: 50, release: 25, mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.85, selectivity: 29, maxCut: 36, protect: false, protectCeilHz: 5000 },
          nodes: [
            { id: 'n1', shape: 'low', hz: 80, spanOct: 1, biasDb: 18, enabled: true },
            // 8 semitones = 2/3 of an octave.
            { id: 'n2', shape: 'bell', hz: 2680, spanOct: 2 / 3, biasDb: 13, enabled: true },
            { id: 'n3', shape: 'high', hz: 4630, spanOct: 1, biasDb: -4.5, enabled: true },
          ],
        },
      },
      setting: 'Nodes: low shelf 80 Hz +18, bell 2.68 kHz +13 (8 st), high shelf 4.63 kHz −4.5; Attack 50 ms, Release 25 ms, Threshold 29, Sharp 85, Depth 100, Mix 100',
      brief: '20–30 s of narration with a harsh or nasal ring on some words, or a boxy room. Untreated.',
    },
    {
      id: 'boxy',
      title: 'Boxy female narration',
      text: 'The cardboard and honk in the low mids ease back on the words that excite them, leaving a clearer, more open voice.',
      // The Boxy / Honky factory preset, verbatim.
      settings: {
        attack: 200, release: 700, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 20, protect: false, protectCeilHz: 5000, maxCut: 12 },
          nodes: [
            { id: 'n1', shape: 'bell', hz: 450, spanOct: 1.2, biasDb: 8, enabled: true },
            { id: 'n2', shape: 'bell', hz: 1300, spanOct: 1, biasDb: 6, enabled: true },
            { id: 'n3', shape: 'low', hz: 150, spanOct: 1, biasDb: -8, enabled: true },
          ],
        },
      },
      setting: 'Boxy / Honky preset: nodes at 450 Hz and 1.3 kHz, the lows stood down',
      brief: '20–30 s of narration with a boxy, honky low-mid tone. Untreated.',
    },
    {
      id: 'sibilance',
      title: 'Sibilant male narration',
      text: 'The hissy S sounds are tamed as they happen and the rest of the voice is left alone: a de-esser that only touches what rings.',
      settings: {
        attack: 50, release: 25, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 36, maxCut: 36, protect: false, protectCeilHz: 5000 },
          nodes: [
            // 2 semitones = 1/6 of an octave, the narrowest a node goes.
            { id: 'n1', shape: 'bell', hz: 5460, spanOct: 1 / 6, biasDb: 18, enabled: true },
            { id: 'n2', shape: 'bell', hz: 8100, spanOct: 1 / 6, biasDb: 10, enabled: true },
          ],
        },
      },
      setting: 'Bell nodes at 5.46 kHz +18 and 8.1 kHz +10 (2 st each); Attack 50 ms, Release 25 ms, Threshold 36, Sharp 80, Depth 100',
      brief: '20–30 s of clean narration whose only fault is harsh S and SH sounds. Untreated.',
    },
    {
      id: 'guitar',
      title: 'Boomy acoustic guitar',
      text: 'A body resonance that booms out on certain notes is held down only when it rings, so every other note keeps its full, warm body.',
      settings: {
        attack: 200, release: 700, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 20, maxCut: 12, protect: false, protectCeilHz: 5000 },
          nodes: [
            { id: 'n1', shape: 'bell', hz: 200, spanOct: 1, biasDb: 10, enabled: true },
            { id: 'n2', shape: 'high', hz: 2000, spanOct: 1.5, biasDb: -8, enabled: true },
          ],
        },
      },
      setting: 'Bell node at 200 Hz +10, the top stood down from 2 kHz; Attack 200 ms, Release 700 ms, max cut 12 dB',
      brief: '20–30 s of a solo acoustic instrument with a boomy body resonance on some notes. Untreated.',
    },
    {
      id: 'drums',
      title: 'Drum loop with a ringing snare',
      text: 'The boxy "boing" that rings on after every snare hit is cut as it rings, while the punch of the hit and the rest of the kit stay untouched.',
      settings: {
        attack: 50, release: 300, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 20, maxCut: 18, protect: false, protectCeilHz: 5000 },
          nodes: [
            { id: 'n1', shape: 'bell', hz: 240, spanOct: 1 / 3, biasDb: 12, enabled: true },
            { id: 'n2', shape: 'high', hz: 1500, spanOct: 1.5, biasDb: -10, enabled: true },
            // The kick is stood down, or the detector reads it as a resonance too.
            { id: 'n3', shape: 'low', hz: 120, spanOct: 1, biasDb: -18, enabled: true },
          ],
        },
      },
      setting: 'Bell node at 240 Hz +12 (1/3 oct), the kick stood down below 120 Hz and the top from 1.5 kHz; Attack 50 ms, Release 300 ms, max cut 18 dB',
      brief: '15–25 s of a drum loop or kit with a ringing snare or tom resonance. Untreated.',
    },
  ],
  hotspots: [
    { shot: 'overlays' },
    { shot: 'display' },
    { shot: 'attack' },
    { shot: 'release' },
    { shot: 'threshold' },
    { shot: 'sharp' },
    { shot: 'depth' },
    { shot: 'mix' },
    { shot: 'trim' },
  ],
  specs: [
    { label: 'Type', value: 'Dynamic, multiband resonance suppression' },
    { label: 'Controls', value: 'Threshold, Depth, Sharp, Attack, Release, Mix, Trim' },
    { label: 'Display', value: 'Live per-frequency cuts' },
    { label: 'Presets', value: 'Factory and your own' },
    { label: 'Works with', value: 'WAV, FLAC, MP3, AIFF, M4A — mono or stereo' },
  ],
}
