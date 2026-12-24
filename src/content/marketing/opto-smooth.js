export default {
  eyebrow: 'Opto leveling amplifier',
  headline: 'The silky, warm sound of a studio legend.',
  pitch: [
    'Modeled after the world\'s most famous opto-compressor, the LA Vintage 2A adds analog warmth and richness to vocals, synths, guitars and full mixes.',
  ],
  description: 'The smooth, warm sound of a classic opto compressor, in your browser. Pull a voice forward and level it without squashing it. Free to use.',

  overviewTitle: 'The sound of countless great vocals',
  overview: [
    'For over 50 years, studio mix engineers have reached for the LA-2A compressor to give vocals warmth, fullness and polish. Its optical cell eases into loud phrases and releases slowly — adding warmth and fullness while remaining remarkably transparent.',
    'LA Vintage 2A is modeled on the way that classic opto compressor eases into loud phrases and lets them go slowly, with a warm tube color of its own, right in your browser.',
  ],

  features: [
    { title: 'Silky opto leveling', text: 'rides whole phrases, so the voice stays even and natural' },
    { title: 'Vocal glue', text: 'pulls a vocal forward, adding presence and clarity' },
    { title: 'Tube warmth', text: 'valve harmonics provide thickness and warmth' },
    { title: 'Multi-stage, program-dependent release', text: 'for smoothest, most natural transparent compression' },
    { title: 'Parallel mode', text: 'blend the dry voice back in for density with natural range' },
    { title: 'Beyond vocals', text: 'the same smooth control on bass, guitar and narration' },
    { title: 'Two-knob simplicity', text: 'turn on auto gain and turn up Peak Reduction until desired effect is reached' },
    { title: 'Free, in your browser', text: 'no plugin to buy, no DAW, nothing to install' },
  ],

  samples: [
    {
      id: 'parallel',
      title: 'Spoken male vocal',
      text: 'Half the dry voice blended back in: natural attacks with a thicker, denser body underneath.',
      settings: { peakReduction: 70, mix: 0.5 },
      setting: 'Peak Reduction 70, Mix 50 %',
      brief: '15–25 s of a sung or spoken vocal with clear consonants and some dynamic range. Unprocessed.',
    },
    {
      id: 'acapella',
      title: 'A cappella female vocal',
      text: 'A sung vocal on its own settles and warms: the louder notes ease back and the whole performance sits fuller and closer.',
      settings: {},
      setting: 'Peak Reduction 50, COMP, Auto makeup, Auto pre-gain',
      brief: '20–30 s of a solo sung vocal with no instruments. Untreated.',
    },
    {
      id: 'soft',
      title: 'Soft male narration',
      text: 'A quiet, intimate read comes forward and fills out, warm and full without losing its hush.',
      settings: {},
      setting: 'Peak Reduction 50, COMP, Auto makeup, Auto pre-gain',
      brief: '20–30 s of quiet, close narration — a soft podcast, bedtime or ASMR-style read. Untreated, recorded on the quiet side.',
    },
    {
      id: 'music',
      title: 'Soft female vocal take',
      text: 'A quieter stretch of a song fills out: fuller, warmer and closer, with nothing squashed.',
      settings: { peakReduction: 55 },
      setting: 'Peak Reduction 55, COMP, Auto makeup',
      brief: '20–30 s of music with a soft or sparse passage — where opto warmth shows best. Untreated.',
    },
  ],

  hotspots: [
    { shot: 'peak-reduction' },
    { shot: 'meter' },
    { shot: 'gain', text: 'Makeup level into the output valve — set for you while AUTO is lit.' },
    { shot: 'auto-makeup' },
    { shot: 'harmonics' },
    { shot: 'pre-gain' },
    { shot: 'lookahead' },
    { shot: 'mode' },
    { shot: 'hf-emph' },
    { shot: 'mix' },
  ],

  specs: [
    { label: 'Type', value: 'Optical leveling amplifier' },
    { label: 'Modes', value: 'Compress (about 3:1), Limit' },
    { label: 'Controls', value: 'Peak Reduction, Gain, Mix, HF Emph, Lookahead, Pre-Gain' },
    { label: 'Processing', value: '4× oversampled gain cell and valve' },
    { label: 'Preview', value: 'Real time, while you play' },
    { label: 'Presets', value: 'Factory and your own' },
    { label: 'Works with', value: 'WAV, FLAC, MP3, AIFF, M4A — mono or stereo' },
  ],
}
