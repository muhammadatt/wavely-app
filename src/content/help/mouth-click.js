export default {
  summary: 'Finds mouth clicks and lip smacks one by one and rebuilds the top end over each, leaving the rest of the voice exactly as it was.',

  intro: [
    'Mouth De-Click removes the small ticks, clicks and lip smacks that a close microphone picks up from the mouth. It listens for short bursts of top end that stand out from the sound around them, and over each one it rebuilds the high band from the audio just before and after.',
    'Only the moments it catches are touched, and only above the FREQUENCY you set: everywhere else the output is the input, sample for sample. The voice’s own pulses repeat every period of its pitch, so they are recognised and left alone.',
  ],

  quickStart: [
    'Select a passage with audible clicks and press Preview — the plugin opens engaged.',
    'Turn on DELTA: you should hear a string of short ticks, never words.',
    'Raise SENSITIVITY until the clicks you can hear are caught, watching the CLICKS counter.',
    'If a click still leaves a dull knock behind, lower FREQUENCY so more of it is rebuilt.',
    'If wet lip smacks leave a tail behind, switch LENGTH to LONG.',
    'Turn DELTA off, compare against bypass and apply.',
  ],

  controls: [
    {
      label: 'IN',
      shot: 'in-meter',
      text: 'The input level, in dBFS.',
    },
    {
      label: 'Activity scope',
      shot: 'scope',
      text: 'The waveform around the playhead, shaded wherever a click was repaired.',
      details: [
        'The playhead is at the centre: what has played is to its left, what is coming to its right.',
        'It freezes on what last played while the transport is stopped, and starts over if playback resumes somewhere else. Click it to start playback.',
      ],
    },
    {
      label: 'CLICKS',
      shot: 'clicks-count',
      text: 'How many clicks have been repaired since the last RESET.',
      details: [
        'The lamp beside it lights for each repair.',
      ],
    },
    {
      label: 'REMOVED',
      shot: 'removed',
      text: 'The level of the largest change a repair made just now, in dBFS.',
      details: [
        'It holds for half a second, so a click a few milliseconds long is still readable.',
      ],
    },
    {
      label: 'RESET',
      shot: 'reset',
      text: 'Sets the CLICKS counter back to zero.',
    },
    {
      label: 'OUT',
      shot: 'out-meter',
      text: 'The output level, in dBFS.',
    },
    {
      label: 'SENSITIVITY',
      shot: 'sensitivity',
      text: 'How easily a click is caught.',
      details: [
        'A click is a burst of top end that stands out from the sound just before and after it. Higher settings catch quieter clicks; lower ones catch only the obvious ones.',
        'Set too high, it starts to catch the hard edges of consonants. A T or K release can still be taken for a click at any setting.',
      ],
      range: '0 to 100',
      default: '50',
    },
    {
      label: 'FREQUENCY',
      shot: 'frequency',
      text: 'Only the band above this is rebuilt over a click.',
      details: [
        'Everything below it is left exactly as it was. Lower takes more of a click’s body; higher leaves more of the voice untouched.',
        'It changes only how a click is repaired, not which clicks are found.',
      ],
      range: '1 to 6 kHz',
      default: '1.5 kHz',
    },
    {
      label: 'LENGTH',
      shot: 'length',
      text: 'How far past a click its repair may reach.',
      details: [
        'SHORT reaches up to 8 ms past the click and suits ticks and short clicks. LONG reaches up to 16 ms, for wet lip smacks whose tail SHORT leaves behind.',
        'A repair always stops sooner once the top end has gone quiet, but in running speech that is rare, so LONG usually takes a little of the sound just after each click as well. Use it where the smacks need it.',
      ],
      range: 'SHORT, LONG',
      default: 'SHORT',
    },
    {
      label: 'DELTA',
      shot: 'delta',
      text: 'Plays only what is being removed, from the button in the title bar.',
      details: [
        'It should sound like short ticks, not words. It is for listening only: Apply always renders the processed audio.',
      ],
      range: 'On, Off',
      default: 'Off',
    },
  ],

  notes: [
    'The plugin runs 50 ms behind the input so it can look ahead at each click. Apply takes the delay out.',
    'It is made for short clicks. For thumps from P and B sounds use the Plosive Tamer, and for steady crackle or noise use Spectral Denoise.',
  ],
}
