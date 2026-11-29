export default {
  effect: 'loudness',
  sample: 'audiobook',
  keyword: 'normalize audio online',
  also: ['normalize audio to -16 lufs', 'audio loudness normalizer', 'normalize audio for podcast', 'acx rms normalize'],
  title: 'Normalize Audio Online — LUFS, Podcast & ACX Levels Free',
  h1: 'Normalize audio online',
  subhead: 'Bring a recording to a standard loudness — podcast, streaming, broadcast or ACX — with the peaks held under a safe ceiling. Free, in your browser.',
  description: 'Normalize audio to -16 LUFS, -23 LUFS or ACX levels online. Measures your file, sets the loudness and holds the peak ceiling. Free, no download.',
  steps: [
    { title: 'Drop in your recording', text: 'It opens in the editor with Loudness Normalize ready and your file already measured.' },
    { title: 'Pick a target', text: 'Podcast (−16 LUFS), broadcast (−23 LUFS) or ACX (−20 dB RMS), each with its own peak ceiling.' },
    { title: 'Apply and check', text: 'The figures shown after Apply are measured on the result, not predicted — then save.' },
  ],
  uses: [
    { title: 'Podcast episodes', text: 'Hit the −16 LUFS most podcast apps expect, so listeners do not reach for the volume.' },
    { title: 'Audiobook chapters', text: 'ACX measures RMS, not LUFS — the ACX target uses the same unweighted measurement it does.' },
    { title: 'Video and broadcast', text: 'Deliver to −23 LUFS (EBU R128) for broadcast-style loudness.' },
  ],
  faq: [
    { q: 'What does it mean to normalize audio?', a: 'Normalizing moves a whole recording to a target level. Loudness normalization targets how loud it sounds (LUFS or RMS) rather than just its highest peak.' },
    { q: 'What loudness should a podcast be?', a: 'Around −16 LUFS integrated with peaks no higher than −1 dBFS is the common target for podcasts and spoken-word streaming.' },
    { q: 'What happens if the target would clip?', a: 'You choose: LIMIT reaches the target and limits the peaks, SAFE applies one clean gain and tells you how far short of the target it stopped.' },
    { q: 'Is it free?', a: 'Yes, free to use and apply, with no account. It runs in your browser, so your file is not uploaded.' },
    { q: 'Does it certify my file for ACX?', a: 'No tool can promise ACX acceptance — ACX also reviews by ear. It does measure RMS and peak the way ACX does, so you can see the numbers before you submit.' },
  ],
  related: ['make-audio-louder', 'compress-vocals', 'remove-background-noise'],
}
