export default {
  summary: 'Measures loudness, peaks, background noise and clipping in the selection or the whole file, without changing the audio.',

  intro: [
    'Statistics measures the selection, or the whole file when nothing is selected: how loud it is on average, how high it peaks, how much background noise sits in the pauses, and whether anything may be clipped.',
    'Use it to see why a file was rejected for its levels, to check a chapter before you submit it, or to compare two recordings. For the whole file it sets the readings beside the levels ACX asks for.',
  ],

  quickStart: [
    'Clear the selection to measure the whole file, or select the part you want to check.',
    'Read the four figures at the top. The line under each one says whether it is in ACX’s range, and by how much it misses.',
    'Press Go to on Peak or Noise floor to put the playhead on that moment, then play it.',
    'Fix what is out, then read it again: the figures update after every edit.',
  ],

  controls: [
    {
      label: 'Average loudness',
      shot: 'average',
      text: 'The average level of everything measured, pauses included (RMS).',
      details: [
        'This is the figure ACX asks to be between −23 and −18. Loudness Normalize moves it there.',
      ],
    },
    {
      label: 'Peak',
      shot: 'peak',
      text: 'The loudest single moment.',
      details: [
        'ACX asks for −3 dBFS or lower. Go to moves the playhead to it, which often turns out to be a pop, a click or a laugh.',
      ],
    },
    {
      label: 'Noise floor',
      shot: 'noise',
      text: 'Your background noise: the level of the quietest half second.',
      details: [
        'ACX asks for −60 dBFS or lower. Go to moves the playhead there. Listen to it: you should hear the room, not a word or a breath.',
        'Stretches of digital silence, such as pauses you muted, are left out, because they would hide the real noise. A line at the bottom says how much was left out.',
        'When the quietest half second is less than 12 dB under the average loudness, it may be your voice rather than a pause, so the window says so and gives no verdict. A very noisy recording reads the same way.',
      ],
    },
    {
      label: 'Integrated loudness',
      shot: 'lufs',
      text: 'Loudness in LUFS, the way podcast and streaming platforms measure it.',
      details: [
        'It leaves out the pauses, so it reads differently from Average loudness on the same file.',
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
    'Levels in range don’t guarantee that ACX accepts a file: it checks the format too, and listens to the recording. Its meters can also read a little differently from these.',
    'If the noise floor is too high, try Room Denoise for a steady hiss or fan, then check it again.',
    'Making a recording louder raises its background noise by the same amount, so check the noise floor after you set the loudness.',
  ],
}
