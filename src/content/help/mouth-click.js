export default {
  summary: 'Finds mouth clicks and lip smacks one by one and rebuilds the top end over each, leaving the rest of the voice exactly as it was.',

  intro: [
    'ClickTame Mouth De-click removes the small ticks, clicks and lip smacks that a close microphone picks up from the mouth. It listens for short bursts of top end that stand out from the sound around them, and over each one it rebuilds the high band from the audio just before and after.',
    'Only the moments it catches are touched, and only as deep as DEPTH reaches: everywhere else the output is the input, sample for sample. The voice’s own pulses repeat every period of its pitch, so they are recognised and left alone.',
  ],

  quickStart: [
    'Select a passage with audible clicks and press Preview — the plugin opens engaged.',
    'Watch the scope: clicks it removes are shaded, and clicks it is letting through are drawn as dashed outlines.',
    'Turn SENSITIVITY up until the clicks you can hear are shaded. Stop before it starts shading the edges of consonants.',
    'Press LISTEN TO REMOVED: you should hear a string of short ticks, never words. Press it again to go back.',
    'If a click still leaves a dull knock behind, turn DEPTH up. If wet lip smacks leave a tail, set CLICK TYPE to SMACKS.',
    'Compare against bypass and apply.',
  ],

  controls: [
    {
      label: 'Activity scope',
      shot: 'scope',
      text: 'The waveform around the playhead: shaded where a click was removed, outlined with a dashed line where a click was let through.',
      details: [
        'The dashed outlines are the near misses: bursts that fell just short of SENSITIVITY. Turning it up catches them, and they fill in. At the top of its travel there are none left to show.',
        'The playhead is at the centre: what has played is to its left, what is coming to its right. It freezes on what last played while the transport is stopped, and starts over if playback resumes somewhere else. Click it to start playback.',
      ],
    },
    {
      label: 'CLICKS REMOVED',
      shot: 'clicks-count',
      text: 'How many clicks have been removed since the last RESET.',
      details: [
        'The lamp beside it lights for each repair.',
      ],
    },
    {
      label: 'RESET',
      shot: 'reset',
      text: 'Sets the CLICKS REMOVED counter back to zero.',
    },
    {
      label: 'LISTEN TO REMOVED',
      shot: 'listen',
      text: 'Plays only what is being taken out.',
      details: [
        'It should sound like a string of short ticks. If you hear parts of words, SENSITIVITY is catching consonants or DEPTH is taking too much.',
        'It is the same switch as DELTA in the title bar, and for listening only: Apply always renders the processed audio.',
      ],
      range: 'On, Off',
      default: 'Off',
    },
    {
      label: 'SENSITIVITY',
      shot: 'sensitivity',
      group: 'DETECT',
      text: 'How faint a click is still caught: from OBVIOUS ones only to FAINT ones too.',
      details: [
        'A click is a burst of top end that stands out from the sound just before and after it. Higher settings catch quieter clicks.',
        'Set too high, it starts to catch the hard edges of consonants. A T or K release can still be taken for a click at any setting.',
        'It changes only which clicks are found, not how they are repaired.',
      ],
      range: '0 to 100',
      default: '50',
    },
    {
      label: 'DEPTH',
      shot: 'depth',
      group: 'REPAIR',
      text: 'How much of each click is rebuilt: from GENTLE, the very top only, to DEEP, most of the click.',
      details: [
        'The number under the knob is where the repair starts: everything above that frequency is rebuilt over the click, everything below it is left exactly as it was. Click the number to type a frequency.',
        'Turn it up if a click leaves a dull knock behind; turn it down if a repair dulls the voice around it.',
        'It changes only how a click is repaired, not which clicks are found.',
      ],
      range: 'Gentle (above 6 kHz) to Deep (above 1 kHz)',
      default: 'above 1.5 kHz',
    },
    {
      label: 'CLICK TYPE',
      shot: 'click-type',
      group: 'REPAIR',
      text: 'TICKS for dry ticks and short clicks, SMACKS for wet lip smacks with a tail.',
      details: [
        'TICKS lets a repair reach up to 8 ms past the click. SMACKS reaches up to 16 ms, for the tails TICKS leaves behind.',
        'A repair always stops sooner once the top end has gone quiet, but in running speech that is rare, so SMACKS usually takes a little of the sound just after each click as well. Use it where the smacks need it.',
      ],
      range: 'TICKS, SMACKS',
      default: 'TICKS',
    },
    {
      label: 'DELTA',
      shot: 'delta',
      text: 'The same as LISTEN TO REMOVED, from the title bar.',
      range: 'On, Off',
      default: 'Off',
    },
  ],

  notes: [
    'The plugin runs 50 ms behind the input so it can look ahead at each click. Apply takes the delay out.',
    'It is made for short clicks. For thumps from P and B sounds use the Plosive Tamer, and for steady crackle or noise use Spectral Denoise.',
  ],
}
