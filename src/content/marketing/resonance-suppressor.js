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
      id: 'room',
      title: 'Muddy male narration, small room',
      text: 'The boomy room modes under the voice are pulled down only when they ring, so the voice keeps its weight but loses the mud.',
      // The Room Ring factory preset (pluginPresets/resoTame.js), verbatim.
      settings: {
        attack: 300, release: 1200, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 20, protect: false, protectCeilHz: 5000, maxCut: 18 },
          nodes: [
            { id: 'n1', shape: 'bell', hz: 110, spanOct: 1.2, biasDb: 8, enabled: true },
            { id: 'n2', shape: 'bell', hz: 260, spanOct: 1, biasDb: 6, enabled: true },
            { id: 'n3', shape: 'high', hz: 3000, spanOct: 1.5, biasDb: -8, enabled: true },
          ],
        },
      },
      setting: 'Room Ring preset: nodes at 110 and 260 Hz, the top stood down, slow 300 / 1200 ms',
      brief: '20–30 s of narration recorded in a small untreated room, with boomy low and low-mid ringing. Untreated.',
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
      // The Sibilance Tame factory preset, verbatim.
      settings: {
        attack: 80, release: 300, mode: 'soft', mix: 1, trim: 0,
        focus: {
          global: { depth: 1, sharpness: 0.8, selectivity: 20, protect: false, protectCeilHz: 5000, maxCut: 12 },
          nodes: [
            { id: 'n1', shape: 'high', hz: 5000, spanOct: 1.2, biasDb: 8, enabled: true },
            { id: 'n2', shape: 'low', hz: 2000, spanOct: 1.5, biasDb: -10, enabled: true },
          ],
        },
      },
      setting: 'Sibilance Tame preset: a high shelf node from 5 kHz, everything below 2 kHz stood down, fast 80 / 300 ms',
      brief: '20–30 s of clean narration whose only fault is harsh S and SH sounds. Untreated.',
    },
    {
      id: 'acapella',
      title: 'A cappella female vocal',
      text: 'A vocal that is nearly right gets a light, even-handed polish: the few notes that poke out ease back and nothing else changes.',
      // The Gentle Polish factory preset, verbatim.
      settings: {
        attack: 300, release: 1200, mode: 'soft', mix: 0.8, trim: 0,
        focus: {
          global: { depth: 0.5, sharpness: 0.8, selectivity: 26, maxCut: 6, protect: false, protectCeilHz: 5000 },
          nodes: [],
        },
      },
      setting: 'Gentle Polish preset: shallow everywhere (Threshold 26, max cut 6 dB), Mix 80 %',
      brief: '20–30 s of a solo sung vocal that is nearly right. Untreated.',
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
