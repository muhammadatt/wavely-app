export default {
  summary: 'Turns each S, SH and CH down only while it sounds, and puts a little air back on the vowels afterwards.',

  intro: [
    'The De-Esser turns down S, SH and CH sounds only while they sound, then puts a little air back on the vowels so the voice does not go dull. A lisp guard stops it from ever pulling an S down far enough to sound like a TH.',
    'Use it when sibilance pokes out of an otherwise good recording and a static high cut would dull everything else. The frequency strip shows exactly which band the detector listens to, and the activity scope shows every place it acted.',
  ],

  quickStart: [
    'Select the passage and press Preview — the plugin opens engaged.',
    'Turn on DELTA and raise AMOUNT until what you hear is sibilance and nothing else.',
    'If bright vowels come through in DELTA, drag LOW up until they drop out.',
    'Move BAND FOCUS to taste: WIDE keeps the tone of each S, SPLIT takes only its top end.',
    'Turn DELTA off, leave AUTO lit on HF RESTORE, compare against bypass and apply.',
  ],

  controls: [
    {
      label: 'LOW',
      shot: 'detect-low',
      text: 'Where the detector starts listening — the lower edge of the shaded band in the frequency strip.',
      details: [
        'The detector decides when to cut; it does not decide what is cut. Raise LOW when bright vowels trip the cut.',
        'Its gain is compensated, so an ordinary S reads the same at any setting and only vowel top end drops out as you raise it.',
        'Drag the handle, or focus it and use the arrow keys: 100 Hz a step, 10 Hz with Shift. Double-click resets it.',
        'Behind the handles is the live spectrum of the input, so you can see where the S energy sits.',
      ],
      range: '3.0 to 8.0 kHz',
      default: '4.0 kHz',
    },
    {
      label: 'HIGH',
      shot: 'detect-high',
      text: 'Where the detector stops listening — the upper edge of the shaded band.',
      details: [
        'Lower it to keep air and breath noise out of the detector. At the top of its travel it reads OFF and the detector hears everything above LOW.',
        'It always stays at least 1.25 times LOW, so the band never closes.',
      ],
      range: '4.0 to 20 kHz, with 20 kHz shown as OFF',
      default: 'OFF',
    },
    {
      label: 'LIVE / MONITOR',
      shot: 'monitor',
      text: 'LIVE plays the processed audio; MONITOR plays only what the detector hears.',
      details: [
        'LIVE plays the processed audio. MONITOR plays the shaded band on its own: the display takes a cyan outline, the band and the spectrum inside it light up cyan and the rest dims, so a vowel or breath leaking into the band is obvious. The OUT meter reads DET while it monitors, since it shows the detector\'s band, not the output.',
        'It is for listening only. Apply always renders the processed audio.',
      ],
      range: 'LIVE, MONITOR',
      default: 'LIVE',
    },
    {
      label: 'IN / GR / OUT',
      shot: 'out-meter',
      text: 'The input and output levels in dBFS, with the gain reduction between them.',
      details: [
        'GR falls from the top as the cut deepens, full at 24 dB, and holds each S for a moment so it can be seen.',
      ],
    },
    {
      label: 'DETECT lamp',
      group: 'DETECT',
      shot: 'deess-lamp',
      text: 'The lamp beside DETECT lights while the de-esser is cutting.',
      details: [
        'It is held for a moment so a short S still shows, and is fully lit at 3 dB of cut.',
      ],
    },
    {
      label: 'SMOOTH / CLASSIC',
      group: 'REDUCE',
      shot: 'mode',
      text: 'Chooses how each S is turned down: by one steady cut per S (SMOOTH), or by a gain that follows it (CLASSIC).',
      details: [
        'SMOOTH listens 200 ms ahead, finds each S as a whole and lowers it by one amount from just before it starts to just after it ends, with short fades outside it — what an editor does by hand with clip gain. The S keeps its own shape and tone; nothing pumps inside it.',
        'SMOOTH delays the sound by 200 ms while you preview. The applied result is lined up with the original.',
        'CLASSIC is the usual de-esser: the cut follows the S moment by moment, with no delay.',
        'Presets saved before SMOOTH existed open in CLASSIC.',
      ],
      default: 'SMOOTH',
    },
    {
      label: 'AMOUNT',
      group: 'REDUCE',
      shot: 'amount',
      text: 'How much de-essing you get, shared between the two cutting stages by BAND FOCUS.',
      details: [
        'The wide band stage turns the whole S down while it lasts, keeping its shape and tone. At full strength it reaches a 4:1 ratio and up to 12 dB of cut.',
        'The split band stage then cuts only the top end above 4.5 kHz, on whatever the wide band stage left hot. At full strength it reaches 6:1 and up to 24 dB.',
        'Threshold, ratio and depth rise together as you turn it up. The thresholds follow the whole file’s gated RMS, so a setting does the same job on a quiet recording and a hot one.',
        'In SMOOTH mode AMOUNT works the same way: as you turn it up it lowers the threshold, so quieter S sounds are caught, and takes a larger share of each S’s excess over the speech around it, so both modes cut about the same at the same setting. The cut is capped at 24 dB.',
        'Drag the knob to read its value. Double-click resets it.',
      ],
      range: '0 to 100 % in steps of 1',
      default: '60 %',
    },
    {
      label: 'BAND FOCUS',
      group: 'REDUCE',
      shot: 'split',
      text: 'Decides where AMOUNT goes: to the wide band stage, the split band stage, or a mix of the two.',
      details: [
        'All the way left, every S is turned down whole and keeps its timbre — usually the most natural sound.',
        'All the way right, only the top end of each S is cut, which keeps more of its level but changes its colour.',
        'The two stages work in series, so the split band stage only takes what the wide band stage did not.',
        'In SMOOTH mode the slider decides how much of the one cut lands below 2.5 kHz: wide turns the whole S down, split cuts only its top.',
      ],
      range: 'ALL WIDE to ALL SPLIT, in steps of 1 %',
      default: 'SMOOTH: all wide. CLASSIC: 67 / 33 (wide / split)',
    },
    {
      label: 'HF RESTORE',
      group: 'RESTORE',
      shot: 'hf-restore',
      text: 'Adds a little top end back after the cut, on the vowels only.',
      details: [
        'Removing sibilance makes the whole file sound duller even when no vowel changed, because the S carried most of the file’s top end. This puts some of that impression back.',
        'It uses Air Boost’s curve and fades out as each S arrives and in the pauses, so it neither hands the cut back to the sibilants nor lifts room noise.',
        'It reads OFF at 0.',
        'Under it, HF LOST shows the top end the cut was measured to take off the selection (with AUTO on or off) and HF RESTORE what the knob puts back, on one scale.',
      ],
      range: 'OFF to +6.0 dB in 0.1 dB steps',
      default: 'Set by AUTO',
    },
    {
      label: 'AUTO (HF RESTORE)',
      group: 'RESTORE',
      shot: 'air-auto',
      text: 'Lets the plugin set HF RESTORE from a measurement of the selection.',
      details: [
        'It measures how much energy above 5 kHz the cut takes off the selection and puts half of it back, so the vowels are not over-brightened to stand in for sibilance that is meant to be gone.',
        'It follows every control that changes the cut. Turning the HF RESTORE knob yourself takes over: AUTO goes out and the value stays.',
      ],
      range: 'On, Off',
      default: 'On',
    },
    {
      label: 'LISP GUARD',
      group: 'REDUCE',
      shot: 'lisp-guard',
      text: 'Stops any S being pulled further below the voice than a normal S sits, so heavy settings cannot turn S into TH.',
      details: [
        'It sets a floor relative to the held voice level (measured between 200 Hz and 3 kHz), from −22 dB at 1 % to −10 dB at 100 %. No cut may take an S below it.',
        'It limits the total of both stages. Flatter fricatives such as F, which sit naturally quieter and cannot lisp, get less of it, so a hot F can still be reduced.',
        'Higher is stricter, for a naturally dark or lispy voice. Lower lets a hot, strident S go deeper. 0 turns it off and the readout shows OFF.',
      ],
      range: 'OFF to 100 % in steps of 1',
      default: '100 % (a −10 dB floor)',
    },
    {
      label: 'SENSITIVITY',
      group: 'DETECT',
      shot: 'sensitivity',
      text: 'Moves the threshold that Amount sets, so you can choose how quiet an S has to be before it is cut. While AUTO beside it is lit it reads 0 dB; turning it takes over.',
      details: [
        'Turning Amount up already lowers the threshold. Sensitivity moves it further from there, in either mode, so Amount keeps its meaning.',
        'Up (+) catches quieter S sounds, for a narrator whose S sits low but still sounds sharp. Down (−) leaves borderline ones alone.',
        'The lisp guard still has the last word, so a high Sensitivity cannot pull an S below its floor.',
      ],
      range: '−12.0 to +12.0 dB in 0.5 dB steps',
      default: '0.0 dB',
    },
    {
      label: 'AUTO (SENSITIVITY)',
      group: 'DETECT',
      shot: 'advanced',
      text: 'Lit, the De-Esser uses the threshold Amount sets and Sensitivity reads 0 dB. Turning the Sensitivity knob takes over: AUTO goes out and the value stays. Light it again to go back to the threshold Amount sets.',
      range: 'On, Off',
      default: 'On',
    },
    {
      label: 'REDUCTION',
      shot: 'reduction',
      text: 'How much the plugin just took off an S, in total, and beside it what each part took.',
      details: [
        'In SMOOTH the well shows the cut on the current S and the 200 ms the preview runs late. In CLASSIC it shows DUCK (the wide band stage) and EQ (the split band stage).',
        'Each figure holds its peak for a second and then falls at 6 dB per second, so a 30 ms S stays on screen long enough to read.',
        'SOFT reads OFF: the onset softener is not in use on this panel.',
      ],
    },
    {
      label: 'Activity scope',
      shot: 'scope',
      text: 'The output waveform around the playhead, shaded wherever the plugin de-essed.',
      details: [
        'The playhead is at the centre: what has played is to its left, what is coming to its right. How strongly a region is shaded follows how deep the cut went.',
        'Reduced regions are shaded cyan. A white bar along the bottom marks where the lisp guard held a cut back (Guarded).',
        'It freezes on what last played while the transport is stopped, and starts over if playback resumes somewhere else. Click it to start playback.',
      ],
    },
    {
      label: 'DELTA',
      shot: 'delta',
      text: 'Plays only what is being removed, from the button in the title bar.',
      details: [
        'It should sound like sibilance and nothing else. Vowels or breath in it mean AMOUNT is too high or LOW too low.',
        'It never includes the HF RESTORE lift, and it is for listening only: Apply always renders the processed audio.',
      ],
      range: 'On, Off',
      default: 'Off',
    },
  ],

  notes: [
    'Quiet material below the threshold passes through untouched, so you can set it for the loudest sibilants without worrying about the rest.',
    'If the S starts to sound like a TH, raise LISP GUARD rather than lowering AMOUNT.',
  ],
}
