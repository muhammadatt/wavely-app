export default {
  eyebrow: 'De-esser',
  headline: 'A smooth, transparent de-esser without the lisp',
  pitch: [
    'Harsh S, SH and CH sounds come down only while they sound, and a touch of air goes back on the vowels so the voice stays bright.',
  ],
  description: 'A transparent de-esser in your browser: smooth harsh S sounds without dulling the voice or causing a lisp, with every cut shown against the threshold. Free.',
  overviewTitle: 'Sibilance under control, clarity intact',
  overview: [
    'Harsh S, SH and CH sounds are among the most tiring things in spoken audio, and the usual fix — a high cut — dulls the whole voice. A good de-esser turns the sibilance down only while it sounds, so the S sounds stop jumping out and everything else keeps its clarity.',
    'Satin De-Esser does exactly that, then puts a little air back on the vowels so the voice stays bright. A lisp guard stops it from ever pulling an S so far down that it sounds like a TH, and the detector view shows what it hears against the threshold, with every place it acted.',
  ],
  features: [
    { title: 'No lisp', text: 'Lisp Guard stops any S from being cut so far that it sounds like a TH' },
    { title: 'One setting, start to finish', text: 'follows your level, so it keeps catching harsh S sounds when you get louder, quieter or drift off the mic' },
    { title: 'Every S keeps its shape', text: 'turns each S down by one steady amount, the way an editor would by hand' },
    { title: 'Your voice stays bright', text: 'HF Restore puts brightness back on the vowels, so the harsh S sounds don’t come back with it' },
    { title: 'Wideband, split-band or in between', text: 'turn the whole S down, or cut only its harsh top end like a dynamic EQ' },
    { title: 'Classic mode, too', text: 'follows each S moment by moment, like a traditional de-esser' },
    { title: 'See every cut', text: 'the waveform is shaded in each place it acted' },
    { title: 'Hear what it takes out', text: 'DELTA plays only what’s being removed' },
    { title: 'Free in your browser', text: 'no plugin to buy, no DAW, nothing to install' },
  ],
  samples: [
    {
      id: 'narration',
      title: 'Sibilant female narration',
      text: 'The S sounds sit back into the voice, and the voice itself stays just as bright.',
      // Amount 85 at Split 20 (80 % wide band): splitAmount(85, 20).
      settings: { mode: 'dynamic', detectHigh: 20000, duck: 68, amount: 17, guard: 80, comp: true },
      setting: 'Amount 85, 80 % wide band, HF Restore AUTO, Lisp Guard 80 %',
      brief: '20–30 s of clean, polished narration whose only fault is harsh S and SH sounds.',
    },
    {
      id: 'male',
      title: 'Sibilant male narration',
      text: 'A deeper voice with sharp S sounds: the hiss eases back and the voice keeps its weight and clarity.',
      // Amount 85 at Split 50: splitAmount(85, 50). Half the wide-band duck of
      // the female clip's 80 %: on this voice the duck's fast gain steps on the
      // voiced body read as clicks (55 steps of 4 dB+ in 4 ms at 80 %, 26 at 50 %),
      // for the same sibilance cut (-6.6 dB above 5 kHz either way).
      settings: { mode: 'dynamic', detectHigh: 20000, duck: 42.5, amount: 42.5, guard: 80, comp: true },
      setting: 'Amount 85, Split 50 % (half wide band, half split band), HF Restore AUTO, Lisp Guard 80 %',
      brief: '20–30 s of male narration with noticeably harsh S and SH sounds, lightly compressed.',
    },
  ],
  hotspots: [
    { shot: 'detect-low' },
    { shot: 'detect-high' },
    { shot: 'monitor' },
    { shot: 'out-meter' },
    { shot: 'amount' },
    { shot: 'split' },
    { shot: 'hf-restore' },
    { shot: 'air-auto' },
    { shot: 'lisp-guard' },
    { shot: 'reduction' },
  ],
  specs: [
    { label: 'Stages', value: 'Wide-band duck, split-band EQ, air restore' },
    { label: 'Detection', value: 'Adjustable band, follows the file’s level' },
    { label: 'Lisp guard', value: 'Yes' },
    { label: 'Preview', value: 'Real time, while you play' },
    { label: 'Works with', value: 'WAV, FLAC, MP3, AIFF, M4A — mono or stereo' },
  ],
}
