export default {
  summary: 'Measures loudness, peaks, background noise and clipping in the selection or the whole file, without changing the audio.',

  intro: [
    'Statistics measures the selection, or the whole file when nothing is selected: how loud it is, how high it peaks, how much background noise sits in the pauses, and whether anything may be clipped.',
    'Use it to check a recording before you edit it, to compare two takes, or to see how a finished file sits next to the level a podcast, a music service or an audiobook platform asks for.',
  ],

  quickStart: [
    'Clear the selection to measure the whole file, or select the part you want to check.',
    'Read the four figures at the top. They update after every edit.',
    'Press Go to on Peak or Noise floor to put the playhead on that moment, then play it.',
    'If the file is going somewhere with a target, choose it under Compare with.',
  ],

  controls: [
    {
      label: 'COUNT MONO AS STEREO',
      shot: 'mono',
      text: 'Reads the loudness of a mono file the way it plays from two speakers, which is 3 dB higher than one channel alone. Shown for mono files.',
      details: [
        'If another meter reads your mono file 3 dB lower than this, it is measuring the one channel. Turn this off to match it.',
        'Only Loudness changes. Loudness Normalize shares this switch, so the two windows always agree.',
      ],
      range: 'On, Off',
      default: 'On',
    },
    {
      label: 'Compare with',
      shot: 'compare',
      text: 'Sets the figures beside a delivery target. Off shows the measurements alone.',
      details: [
        'Podcast, Spotify / YouTube and Broadcast show how far the file is from the usual loudness, and whether its true peak is over the limit. These are norms, not tests: most players turn a file up or down to match.',
        'ACX is for audiobooks. It does check files against fixed limits, so here each figure says whether it is in range. The comparison needs the whole file, so clear the selection first.',
        'The window remembers your choice.',
      ],
      range: 'Off, Podcast, Spotify / YouTube, Broadcast, ACX',
      default: 'Off',
    },
    {
      label: 'Copy as text',
      shot: 'copy',
      text: 'Copies every figure in the window as plain text, ready to paste into an email or your notes.',
      details: [
        'The text starts with the file name and the part that was measured. The comparison is included when Compare with is on.',
      ],
    },
    {
      label: 'Loudness',
      shot: 'lufs',
      text: 'How loud it sounds overall, in LUFS, the way podcast, music and video services measure it.',
      details: [
        'It leaves out the pauses, so it reads differently from Average level on the same file. Loudness Normalize moves it to a target.',
      ],
    },
    {
      label: 'Peak',
      shot: 'peak',
      text: 'The loudest single moment.',
      details: [
        'Go to moves the playhead to it, which often turns out to be a pop, a click or a laugh.',
      ],
    },
    {
      label: 'Noise floor',
      shot: 'noise',
      text: 'Your background noise: the level of the quietest half second.',
      details: [
        'Lower is quieter. Go to moves the playhead there. Listen to it: you should hear the room, not a word or a breath.',
        'Stretches of digital silence, such as pauses you muted, are left out, because they would hide the real noise. A line at the bottom says how much was left out.',
        'When the quietest half second is less than 12 dB under the average level, it may be your voice or the music rather than a pause, and the window says so. A very noisy recording reads the same way.',
      ],
    },
    {
      label: 'Average level',
      shot: 'average',
      text: 'The average level of everything measured, pauses included (RMS).',
      details: [
        'Useful for comparing takes, and it is the figure ACX uses for audiobooks.',
      ],
    },
    {
      label: 'Per channel',
      shot: 'channels',
      text: 'The same levels for each channel, with the loudest and quietest 50 ms and the DC offset.',
      details: [
        'A wide gap between Left and Right means one side was recorded louder. True peak is the level between samples, which can be higher than the peak and is what streaming platforms limit.',
        'DC offset is how far the waveform sits off its center line. Anything near 0 % is fine.',
      ],
    },
    {
      label: 'Possibly clipped samples',
      shot: 'clipped',
      text: 'How many samples reach full scale, where a recording distorts.',
      details: [
        'Go to moves the playhead to the first one. A few can be harmless; many close together usually sound like crackle on the loudest words.',
        'It finds clipping only at full scale. A recording that was clipped and then turned down reads 0.',
      ],
    },
  ],

  notes: [
    'It measures the file, not what an effect is previewing. Apply the effect first, then read the result.',
    'If the noise floor is too high, try SoftRoom Denoiser for a steady hiss or fan, then check it again.',
    'Making a recording louder raises its background noise by the same amount, so check the noise floor after you set the loudness.',
    'Making audiobooks? Levels in range don’t guarantee that ACX accepts a file: it checks the format too, and listens to the recording. Its meters can also read a little differently from these.',
  ],
}
