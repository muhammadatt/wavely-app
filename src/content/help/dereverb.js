export default {
  summary: 'Takes the room’s echo out of a voice recorded in a reverberant space.',

  intro: [
    'Dereverb shortens the tail a room leaves after every word. It predicts the echo in each frequency band from what the voice has just said, and subtracts the prediction, so it removes the tail under the next word as well as in the pauses. The first few hundredths of a second of the room, which arrive with the voice, are left alone.',
    'Use it on a voice recorded in an untreated room or a kitchen, or a lavalier in a live space. It runs live in your browser: it learns the room while the audio plays, so you hear the result as you listen.',
  ],

  quickStart: [
    'Select the passage to clean, or the whole take.',
    'Press Preview and listen for a couple of seconds while it learns the room.',
    'Switch ON / BYPASS to compare. Use DELTA to hear only the echo it is taking out.',
    'If the voice sounds hollow or dry, lower MIX.',
    'Apply. Then run Spectral Denoise for any hiss that is left.',
  ],

  controls: [
    {
      label: 'IN',
      shot: 'in-meter',
      text: 'The level going into Dereverb.',
    },
    {
      label: 'MIX',
      shot: 'mix',
      text: 'How much of the dereverberated audio to keep.',
      details: [
        'Below 100 % blends some of the original room back in, for a less dry sound.',
        'Drag the knob, or click the value under it to type one. Double-click to reset.',
      ],
      range: '0 to 100 % in 1 % steps',
      default: '100 %',
    },
    {
      label: 'OUT',
      shot: 'out-meter',
      text: 'The level coming out, after the echo is removed.',
    },
  ],

  notes: [
    'It learns the room from the audio as it plays and starts over when you switch files. The first second or two after you turn it on removes less. Apply reads a few seconds of the audio before the selection, so the selection is processed with the room already learned.',
    'Run it before Spectral Denoise and before compression. Dereverb assumes the room is the same throughout, which the changing gains of a denoiser or a compressor are not.',
    'It takes out the late tail of the room. The early reflections that colour a voice, a boxy sound, arrive with the voice itself and stay.',
    'It adds about 58 ms of delay while previewing. Apply lines the result up exactly.',
    'Preview is free. Applying Dereverb is a Pro feature.',
  ],
}
