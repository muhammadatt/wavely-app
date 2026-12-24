/**
 * Built on SoftRoom Denoiser, not DeReverb, so the page can say "Free" (DeReverb's
 * Apply is Pro). Copy from the owner's "Page drafts" doc (December 2026).
 * ⚠ `sample` is the audiobook clip, whose room is fairly dry (measured T60
 * ~0.26 s, the DeReverb page's echo clip 0.34): an echoier take rendered through
 * SoftRoom Denoiser would show the job better.
 */
export default {
  effect: 'spectral-denoise',
  sample: 'female',
  name: 'Remove echo',
  blurb: 'Make an echoey room sound closer to the mic',
  icon: 'reverb',
  keyword: 'remove echo from audio',
  also: ['remove reverb from audio', 'reduce echo in recording', 'fix echoey audio', 'voice sounds hollow', 'remove room echo from voice'],
  title: 'Remove Echo From Audio Online — Fix Echoey Voice Recordings Free',
  h1: 'Does your recording sound echoey or hollow?',
  subhead: 'That’s the room bouncing your voice back into the mic. Turn the echo down so you sound closer, without recording again. Free, in your browser.',
  description: 'Remove echo and room reverb from voice recordings online. Make an echoey podcast or narration sound closer to the mic. Free, in your browser, nothing uploaded.',
  howTo: 'How to remove echo from audio',
  demo: 'echo',
  mini: { name: ['ROOM', 'DENOISE'], knobs: [['Reverb', 65], ['Echo', 65]] },
  result: 'Echo reduced',
  steps: [
    { title: 'Drop in your recording', text: 'It opens with SoftRoom Denoiser, which learns the background noise from the quiet moments. Press Continue.' },
    { title: 'Pull Reverb and Echo down', text: 'Reverb brings your voice closer while you speak. Echo dries out the gaps between words. If there’s hiss or a fan too, pull Noise down as well.' },
    { title: 'Apply and save', text: 'Compare with bypass, then apply it to the file and save.' },
  ],
  faq: [
    { q: 'Why does my recording sound echoey?', a: 'Hard surfaces like walls, windows and wood floors bounce your voice back into the mic. The further you sit from the mic, the more of the room it hears. Almost every untreated room does it.' },
    { q: 'Can you really remove echo after recording?', a: 'You can turn it down a lot. An EQ or a noise gate can’t, which is why people are often told to record again. SoftRoom Denoiser learns how your room rings and takes that ring down under your words as well as between them.' },
    { q: 'Will it make my voice sound thin or underwater?', a: 'SoftRoom Denoiser shows how much your settings cut into your voice while you adjust them, so you can stop before it sounds thin.' },
    { q: 'Should I fix my room instead?', a: 'Both help. Blankets, a closet full of clothes or sitting closer to the mic cut echo before it’s recorded. SoftRoom Denoiser cleans up what’s left, and works on recordings you’ve already made.' },
    { q: 'Is it free?', a: 'Yes, free with no account, and it runs in your browser, so your recording isn’t uploaded.' },
  ],
  related: ['remove-hum-from-audio', 'make-voice-clearer', 'normalize-audio'],
}
