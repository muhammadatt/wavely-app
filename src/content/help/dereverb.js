export default {
  summary: 'Takes the room’s echo out of a voice recorded in a reverberant space.',

  intro: [
    'Dereverb shortens the tail a room leaves after every word. It predicts the echo in each frequency band from what the voice has just said, and subtracts the prediction, so it removes the tail under the next word as well as in the pauses. The first few hundredths of a second of the room, which arrive with the voice, are left alone.',
    'Use it on a voice recorded in an untreated room or a kitchen, or a lavalier in a live space. It runs in your browser and is an offline process: Process works on the whole selection, and Undo takes it back.',
  ],

  quickStart: [
    'Select the whole take, or at least several seconds of it: the process learns the room from the selection.',
    'Leave STRENGTH on MEDIUM and press Process selection.',
    'Listen in the editor. Undo puts the original back.',
    'If the tail is still long, undo, choose STRONG and process again. If the voice sounds hollow, undo and lower MIX.',
    'Then run Spectral Denoise for any hiss that is left.',
  ],

  controls: [
    {
      label: 'LIGHT / MEDIUM / STRONG',
      group: 'STRENGTH',
      shot: 'strength',
      text: 'How far into the room’s tail the process reaches.',
      details: [
        'LIGHT predicts about a tenth of a second of tail and is the quickest.',
        'MEDIUM predicts about a fifth of a second, and suits most small and medium rooms.',
        'STRONG reaches a little further with finer timing, for a live room, and takes several times longer than MEDIUM.',
        'The line under the tiles describes the chosen strength.',
      ],
      range: 'LIGHT, MEDIUM, STRONG',
      default: 'MEDIUM',
    },
    {
      label: 'MIX',
      shot: 'mix',
      text: 'How much of the processed audio to keep.',
      details: [
        'Below 100 % blends some of the original room back in, for a less dry sound.',
        'Turn the knob or drag the readout beside it. Double-click either to reset.',
      ],
      range: '0 to 100 % in 1 % steps',
      default: '100 %',
    },
  ],

  notes: [
    'Run it before Spectral Denoise and before compression. Dereverb assumes the room is the same throughout, which the gains of a denoiser or a compressor are not.',
    'It needs a few seconds of speech to learn the room from. On a very short selection it removes less.',
    'There is no preview: listen after Process, and use Undo to try other settings. While it runs you can Cancel without changing anything.',
    'Dereverb is a Pro feature.',
  ],
}
