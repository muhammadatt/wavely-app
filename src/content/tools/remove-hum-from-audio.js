export default {
  effect: 'hum-remover',
  sample: 'voice',
  keyword: 'remove hum from audio',
  also: ['remove 60hz hum', 'remove 50hz hum', 'remove electrical buzz from audio', 'ground loop hum removal'],
  title: 'Remove Hum From Audio Online — 50/60 Hz Buzz Remover Free',
  h1: 'Remove hum from audio',
  subhead: 'Find and remove electrical hum and buzz — 50 or 60 Hz and its harmonics — without thinning the voice. Free, in your browser.',
  description: 'Remove 50 Hz and 60 Hz electrical hum and buzz from recordings online. Finds the hum and its harmonics automatically. Free, no download.',
  steps: [
    { title: 'Drop in your recording', text: 'It opens in the editor with the Hum Remover ready.' },
    { title: 'Press Analyse', text: 'It finds the hum’s exact frequency and the harmonics that make it buzz.' },
    { title: 'Listen, apply, save', text: 'Play to hear the hum go, then apply it to the file and save.' },
  ],
  uses: [
    { title: 'Ground-loop hum', text: 'The steady drone from a laptop on its charger or a cable near power.' },
    { title: 'Buzzy interfaces and lights', text: 'Buzz from dimmers, fluorescent lights and cheap USB interfaces.' },
    { title: 'Old recordings', text: 'Mains hum on tape transfers and archive audio.' },
  ],
  faq: [
    { q: 'What causes hum in a recording?', a: 'Mains electricity runs at 50 Hz (most of the world) or 60 Hz (the Americas), and it leaks into audio through ground loops, cables and nearby equipment as a low drone and its harmonics.' },
    { q: 'Do I need to know if it is 50 or 60 Hz?', a: 'No. Analyse measures the recording and finds the frequency and its harmonics for you.' },
    { q: 'Will it affect the voice?', a: 'It cuts narrow notches at the hum and its harmonics, so the rest of the spectrum is left alone.' },
    { q: 'Is it free?', a: 'Yes, free with no account, and it runs in your browser.' },
  ],
  related: ['remove-background-noise', 'make-voice-clearer', 'normalize-audio'],
}
