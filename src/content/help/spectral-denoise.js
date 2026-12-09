export default {
  summary: 'Turns down steady background noise, such as hiss, fans and room tone, in the browser, using a noise profile learned from the recording.',

  intro: [
    'Spectral Denoise learns what the background noise of a recording sounds like and turns that noise down wherever it is louder than the voice, all in the browser with no upload.',
    'It works on steady noise: hiss, a computer fan, air conditioning, preamp noise. Noise that changes from moment to moment, such as traffic, keyboards or other voices, passes through. For that, use Noise Reduction.',
    'NOISE FROM chooses where the noise comes from: a SELECTION of room tone you pick, AUTO (the quietest tenth of the file), or ADAPTIVE, which follows the noise as it plays, for noise that rises and falls or a place in the Effect Chain after a compressor.',
  ],

  quickStart: [
    'Select the part of the file to clean, or the whole file.',
    'Turn the plugin on. The window opens on FIND THE NOISE: on AUTO it learns the noise from the quietest moments of the whole file. Check the status line, then press Continue.',
    'Play, and raise the REDUCTION fader until the noise in the pauses is low enough.',
    'Raise SENS until the amber NOISE LEFT IN on the display is (nearly) gone, and watch the red VOICE LOST at its top and the voice figure under RESULT: stop before the voice figure turns amber, or lower SENS or REDUCTION if it does. If the noise will not go down as far as REDUCTION asks ("36 of 50 dB reached" turns amber), raise SENS.',
    'To learn the noise again or from somewhere else, press NOISE PROFILE to go back.',
    'Apply.',
  ],

  controls: [
    {
      label: 'Spectrum',
      shot: 'spectrum',
      text: 'Both sides of the trade-off in one picture: the noise and how much of it is left in, around the dashed line, and in red along the top, how much of the voice the settings cut into.',
      details: [
        'The dashed line is the noise the plugin works from with SENSITIVITY added: anything below it counts as noise. Drag it up or down, or use the SENS fader beside the plot: both move the same line.',
        'Around the line, a grey band shows how far the noise wobbles from moment to moment. The part of it above the line, in amber (NOISE LEFT IN), is noise loud enough to pass for sound, so it is kept. Raise the line until the amber is (nearly) gone.',
        'VOICE LOST hangs from the top of the display: at each frequency, how far on average the settings cut the parts of the sound that stand well above the noise — the voice, and anything else as loud, such as a breath. Its depth runs to 12 dB at the dotted line. Raising SENS or REDUCTION grows it, usually first in the top end, where word endings and sibilance sit near the noise. It is measured on a sample of the selection (or the file), so it shows without playback and settles a moment after a fader stops.',
        'While the file plays, the output is drawn as a faint amber line over the picture.',
      ],
    },
    {
      label: 'Noise',
      shot: 'floor',
      text: 'The level of the noise the plugin is working from: learned, or on ADAPTIVE the level it is tracking.',
    },
    {
      label: 'NOISE FROM',
      shot: 'noise-from',
      text: 'On the FIND THE NOISE screen, which the window opens on while there is no noise to work from. Where the noise comes from: SELECTION learns it from a stretch you select; AUTO (FROM PAUSES) from the quietest tenth of the file, which on speech is the pauses; ADAPTIVE follows it while the audio plays.',
      details: [
        'On SELECTION, select a second or two of room tone with no voice in it and press Learn from selection. Before you press it, the status line turns amber if the selection seems to hold speech or is longer than five seconds. In the Effect Chain, once the effects before this one have changed, the button reads Relearn.',
        'SELECTION and AUTO each keep their own profile for each file, so switching between them throws nothing away.',
        'SELECTION and AUTO are the cleanest on steady noise, and what you hear in preview is exactly what Apply writes.',
        'ADAPTIVE follows noise that falls at once and noise that rises within about three seconds — a sudden rise, such as an air conditioner switching on, comes through for those seconds. It keeps out of the noise any stretch of speech shorter than about two and a half seconds. It needs nothing learned and never goes out of date in the Effect Chain, so it suits a place after a compressor or leveller. On steady noise it leaves a little more twinkle in the pauses.',
        'In ADAPTIVE, a sound held for about three seconds or longer, such as a sung note, starts to be treated as noise.',
      ],
      range: 'SELECTION, AUTO, ADAPTIVE',
      default: 'AUTO',
    },
    {
      label: 'Status line',
      shot: 'status',
      text: 'One line saying where the noise was learned, on both screens. Hover it for the details: how much was learned, how loud the noise is, how far it sits under the speech and, in the Effect Chain, the effects it was heard through.',
      details: [
        'It turns amber when the noise it learned looks doubtful: when the quiet moments AUTO found are not steady noise (on a file with few clean pauses they take in breaths and quiet syllables, or the noise changes level), when the noise comes within 12 dB of the voice in one part of the spectrum, or when a SELECTION holds more than room tone. Try SELECTION with a stretch of pure room tone, or ADAPTIVE.',
        'In the Effect Chain, it turns amber when the effects before this one have changed since the noise was learned.',
      ],
    },
    {
      label: 'Continue',
      shot: 'continue',
      text: 'Leaves FIND THE NOISE for the reduction controls, once there is noise to work from: learned, or ADAPTIVE.',
    },
    {
      label: 'NOISE PROFILE',
      shot: 'noise-profile',
      text: 'Goes back to FIND THE NOISE, to change where the noise comes from or learn it again. It turns amber when the status line warns.',
    },
    {
      label: 'Noise strip',
      shot: 'strip',
      text: 'The whole file, showing where the noise was heard: the quietest moments on AUTO, the learned stretch on SELECTION, and on ADAPTIVE the noise level it tracked wherever the file has played.',
    },
    {
      label: 'Voice',
      shot: 'voice-loss',
      text: 'Under RESULT: the average cut on the voice at these settings, the figure the red VOICE LOST area shows by frequency. Green while the voice is left alone, amber from 0.5 dB, red from 1.5 dB.',
      details: [
        'Measured by running the plugin over up to ten seconds of the selection (or the whole file, with nothing selected). Anything well above the noise counts as voice, so a loud breath does too.',
      ],
    },
    {
      label: 'REDUCTION',
      shot: 'reduction',
      text: 'The fader beside SENS: how far the noise is turned down. RESULT, under the faders, shows where the noise actually ends up at these settings.',
      details: [
        'Higher removes more noise. Past about 20 dB the voice can start to sound thin or watery.',
        'The two RESULT lines are measured, not worked out from the fader: where the noise ends up, and how much of the REDUCTION asked for it actually got ("36 of 50 dB reached"). REDUCTION is how deep the noise may go; SENSITIVITY decides how much of the sound counts as noise. At a low SENSITIVITY the louder noise is left alone, so a deep REDUCTION is not reached and the second line turns amber; raise SENSITIVITY to go deeper.',
      ],
      range: '0 to 60 dB',
      default: '12 dB',
    },
    {
      label: 'SENS',
      shot: 'threshold',
      text: 'Sensitivity, the fader beside the spectrum: how much counts as noise. Higher catches more of it.',
      details: [
        'The number is how far the dashed line sits above the noise’s average level, in dB. Noise wobbles a few dB above its own average, so at 0 dB its louder moments stand above the line and come through; at +6 dB nearly all of it sits under the line. Dragging the dashed line on the spectrum sets the same value; double-click the fader to reset it.',
        'It sets how far above the learned noise a sound must be to be kept. Raise it if some noise still comes through or REDUCTION stops short. Lower it if quiet parts of the voice are being removed.',
        'Together with REDUCTION it decides how far the noise goes down: at 0 dB the noise stops well short of a deep REDUCTION, at +6 dB and above it follows the knob.',
      ],
      range: '−6 to +12 dB',
      default: '+3 dB',
    },
    {
      label: 'LEFTOVER NOISE',
      shot: 'smoothing',
      text: 'How the noise that is left sounds between words: low keeps its natural texture, high smooths it into a soft hiss rather than a twinkle.',
      details: [
        'It acts only where the noise is louder than the voice, so it leaves the voice alone.',
        'It changes the texture of what is left, not how much is removed: at a deep REDUCTION the leftover can still flutter a little.',
      ],
      range: '0 to 100',
      default: '50',
    },
    {
      label: 'IN',
      shot: 'in-meter',
      text: 'The level going into the denoiser. It reads down to −90 dBFS, so in a pause you can see the noise level.',
    },
    {
      label: 'OUT',
      shot: 'out-meter',
      text: 'The level coming out of the denoiser. In a pause it sits below IN by about what the noise went down.',
    },
  ],

  notes: [
    'In the Effect Chain, it learns the noise as it sounds after the effects before it, then keeps that profile for preview and Apply. If you change those effects, the status line says so: press Relearn to learn again. Put it first in the chain for the best result, before any compressor.',
    'The profile is kept for each open file, so every tab is cleaned with its own noise.',
    'Everything runs on your device. Nothing is uploaded.',
  ],
}
