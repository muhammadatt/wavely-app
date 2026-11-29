/**
 * ⚠ DEV-ONLY UNTIL THE FREE NOISE REDUCTION SHIPS (owner, November 2026). The
 * copy promises a FREE background-noise remover, which production does not
 * have yet — today's Noise Reduction is Pro with no preview. `release: 'dev'`
 * keeps this page out of production builds; `feature: null` overrides the
 * effect's Pro plan for the page's pricing line. When the free option ships:
 * point `effect` at it (or keep `noise-reduction` if it lives there), give it a
 * rendered sample, and delete the `release` line.
 */
export default {
  release: 'dev',
  effect: 'noise-reduction',
  feature: null,
  keyword: 'remove background noise from audio',
  also: ['remove background noise from audio online free', 'noise reduction online', 'remove fan noise from audio', 'remove hiss from audio', 'clean up audio online'],
  title: 'Remove Background Noise From Audio Online — Free AI Noise Removal',
  h1: 'Remove background noise from audio',
  subhead: 'Take away hiss, fans, air conditioning and room noise with AI noise reduction — and keep your voice sounding like you. Free, in your browser.',
  description: 'Remove background noise from audio online free: AI noise reduction takes away hiss, fans and room noise and keeps the voice natural. No download.',
  steps: [
    { title: 'Drop in your recording', text: 'It opens in the editor with Noise Reduction ready.' },
    { title: 'Process', text: 'AI noise reduction separates your voice from the noise around it and removes the noise.' },
    { title: 'Listen and save', text: 'Blend a little of the original back with Mix if you like, then save. Undo if you change your mind.' },
  ],
  uses: [
    { title: 'Home studios', text: 'Fans, computers, air conditioning and fridge hum under every phrase.' },
    { title: 'Podcasts and interviews', text: 'Room noise and hiss from guests recording wherever they are.' },
    { title: 'Audiobooks', text: 'Bring the room tone down toward the quiet floor reviewers listen for.' },
  ],
  faq: [
    { q: 'How do I remove background noise from a recording?', a: 'Open it here and press Process: a neural network trained on speech separates your voice from the noise and removes the noise.' },
    { q: 'Will it make my voice sound robotic?', a: 'It is built to stay natural, and Mix lets you blend some of the original back if a recording needs a lighter touch.' },
    { q: 'Is it free?', a: 'Yes, background noise removal is free. Pro adds the Deep Clean pass for mouth clicks and stubborn noise, and chapter-length processing.' },
    { q: 'What noise can it remove?', a: 'Steady noise works best: hiss, fans, air conditioning, computer and room noise. Sudden sounds like a door or a dog bark are harder for any noise reducer.' },
  ],
  related: ['remove-hum-from-audio', 'make-voice-clearer', 'normalize-audio'],
}
