export default {
  summary: 'Cleans up the noise a home studio adds to a voice — steady hiss, fans and room tone, the room’s reverb and its echo — in the browser, using a noise profile learned from the recording.',

  intro: [
    'SoftRoom Denoiser (earlier called Room Denoise and Spectral Denoise) is made for the noise of a home studio. It learns what the background noise of a recording sounds like and turns that noise down wherever it is louder than the voice, all in the browser with no upload.',
    'It works on steady noise: hiss, a computer fan, air conditioning, preamp noise. Noise that changes from moment to moment, such as wind, traffic, a crying baby, keyboards or other voices, passes through. For that, use VoxClear AI Noise Reduction. ECHO also turns down the echo a room leaves after each word, the tail that fills the gaps when the mic is a little far away in an untreated room; it shortens that tail, not the boxy colour the room gives the voice itself. REVERB takes the room off the voice while it speaks: it learns how the room rings as the file plays and subtracts the reverberation it predicts, making a voice recorded a little far from the mic sound closer.',
    'NOISE FROM chooses where the noise comes from: a SELECTION of room tone you pick, AUTO (up to two seconds of the quietest steady noise in the file), or ADAPTIVE, which follows the noise as it plays, for noise that rises and falls or a place in the Effect Chain after a compressor.',
  ],

  quickStart: [
    'Select the part of the file to clean, or the whole file.',
    'Turn the plugin on. The window opens on FIND THE NOISE: on AUTO it learns the noise from the quietest moments of the whole file. Check the status line, then press Continue.',
    'Play, and pull the NOISE fader down until the noise in the pauses is low enough. NOISE, REVERB and ECHO run downward: lower on the fader is more.',
    'Raise THRESH (the navy fader, first on the left) to take the noise further down (the amber NOISE sinks), and watch the red VOICE strip above it and the voice figure under RESULT: stop before the voice figure turns yellow, or lower THRESH or move the NOISE fader back up if it does. If the noise will not go down as far as the NOISE fader asks (REACHED, "36 of 50 dB", turns amber), raise THRESH further.',
    'If the voice sounds distant or roomy, pull REVERB down until it sounds closer. If the room echoes, pull ECHO down until the gaps between words sound drier, watching the voice figure: removing echo costs the voice a little level. To learn the noise again, press CHANGE on the NOISE PROFILE card.',
    'Apply.',
  ],

  controls: [
    {
      label: 'Spectrum',
      shot: 'spectrum',
      text: 'How far these settings push the noise down, and in red along the top, how much of the voice they cut into.',
      details: [
        'The amber area (NOISE) is where these settings put the noise, measured — the same figure RESULT prints. With the NOISE fader at 0 it sits where the noise started; pulling that fader down or raising THRESH sinks it, and a dashed amber line stays where it began: the noise the plugin works from, learned from the pauses or your selection, or on ADAPTIVE the level it is tracking. CHANGE on the NOISE PROFILE card learns it again.',
        'The solid white line (THRESH) is the line the plugin decides against: the noise profile raised by the THRESH fader, and it moves as soon as the fader does. Sound under it counts as noise and is turned down; sound above it is kept.',
        'While the file plays, a thin grey line (INPUT) shows the sound coming in at each frequency right now: in a pause it drops onto the noise profile, in speech the voice rises above it. It is hidden while stopped.',
        'A blue area (REVERB) shows the reverberation REVERB aims at: at each frequency, the part of the sound the plugin predicts is the room ringing, where it stands over the noise, from where the REVERB fader leaves it now down to the noise. It shows in full with REVERB at 0; pulling REVERB down shrinks it, and at 100 it is gone. The dashed blue line is where it started. Like the ECHO area, it shows what the fader aims at, not how much quieter the sound will measure: the reverberation sits under the voice, so taking it away lowers the overall level far less than the area suggests. It is measured on a short sample while the plugin is still learning the room, so on a long file REVERB takes a little more than it shows.',
        'A violet area (ECHO) shows the echo ECHO aims at: at each frequency, the late tail the plugin predicts where it stands over the noise, from where ECHO’s depth leaves it now down to the noise. It shows in full with the ECHO fader at 0, so you can see what there is to take before you move it; raising ECHO shrinks it, and at ECHO 100 it is gone. The dashed violet line is where it started. It is drawn the way the blue REVERB area is, and like that one it shows what the control aims at, not how much quieter the sound will measure: the echo overlaps the voice, and the cut is held back in the first moments after a word. RESULT’s ECHO row is the measured figure: taken, of what ECHO can reach. It is an average over a sample of the selection (or the file), like VOICE LOST, and does not move while playing. Only the late tail is counted: the first reflections arrive with the voice and are left alone.',
        'VOICE LOST is the strip along the top, on the same frequency scale: at each frequency, how far on average the settings cut the parts of the sound that stand well above the noise — the voice, and anything else as loud, such as a breath. A bar hangs from the top of the strip, full depth at 12 dB, and turns a stronger red the deeper the cut. Raising THRESH or pulling the NOISE fader down grows it, usually first in the top end, where word endings and sibilance sit near the noise. It is measured on a sample of the selection (or the file), so it shows without playback and settles a moment after a fader stops.',
        'Each name in the legend above the display — THRESH, NOISE, REVERB, ECHO and VOICE LOST — is also a switch: click it to hide that layer, click again to bring it back. A hidden one is greyed out in the legend. With VOICE LOST hidden the plot takes the strip’s height. The browser remembers your choice.',
      ],
    },
    {
      label: 'Noise',
      shot: 'floor',
      text: 'The NOISE row of the RESULT card: the level of the noise the plugin is working from (learned, or on ADAPTIVE the level it is tracking) and, after the arrow, where these settings take it, measured.',
    },
    {
      label: 'NOISE FROM',
      shot: 'noise-from',
      text: 'On the FIND THE NOISE screen, which the window opens on while there is no noise to work from. Where the noise comes from: SELECTION learns it from a stretch you select; AUTO (FROM PAUSES) from up to two seconds of the quietest STEADY noise in the file, which on speech is the pauses, leaving out breaths, word tails and anything else that rises and falls; ADAPTIVE follows it while the audio plays.',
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
        'On AUTO, “No steady pauses found” means no gap in the file holds steady noise long enough to learn from, so it fell back on the file’s quietest moments, and those turned out to hold more than noise: usually the echo of the words before them. (When the quietest moments measure as clean noise, it just uses them and says nothing.) Use ADAPTIVE for a file like that, or SELECTION with a stretch of pure room tone if there is one.',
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
      label: 'CHANGE',
      shot: 'noise-profile',
      text: 'On the NOISE PROFILE card, beside the chip naming where the noise comes from (AUTO, SELECTION or ADAPTIVE): goes back to FIND THE NOISE, to change the source or learn it again. It turns amber when the status line warns.',
    },
    {
      label: 'Noise strip',
      shot: 'strip',
      text: 'The whole file as a waveform, showing where the noise was heard: the stretches of steady noise AUTO learned from (in amber, a thin amber line where one is short), the learned stretch on SELECTION, and on ADAPTIVE the noise level it tracked wherever the file has played.',
      details: [
        'When AUTO finds no steady noise, the strip reads NO STEADY NOISE · QUIETEST PARTS USED and marks the quietest moments it used instead.',
        'LIN / dB in its corner switches the scale. LIN draws the waveform as the editor does, where the noise in the pauses is nearly flat; dB draws it on a log scale from the file\'s loudest moment down, so the pauses — where the noise lives — show. The choice is kept in this browser.',
      ],
    },
    {
      label: 'Voice',
      shot: 'voice-loss',
      text: 'The VOICE row of the RESULT card: the average cut on the voice at these settings, the figure the red VOICE LOST area shows by frequency. Green while the voice is left alone, yellow from 0.5 dB, red from 1.5 dB.',
      details: [
        'Measured by running the plugin over up to ten seconds of the selection (or the whole file, with nothing selected). Anything well above the noise counts as voice, so a loud breath does too.',
      ],
    },
    {
      label: 'THRESH',
      shot: 'threshold',
      text: 'Threshold, the navy fader on the left: how much counts as noise. Up (a higher number) catches more of it. It draws the white THRESH line on the display, the noise profile raised by this many dB, and the line moves with the fader: sound under it counts as noise. Unlike NOISE, ECHO and REVERB, which set amounts and run down, it runs up, with its line.',
      details: [
        'The number is how far above the noise’s average level a sound must be to count as more than noise, in dB. Noise wobbles a few dB above its own average, so at 0 dB its louder moments pass as sound and come through; at +6 dB nearly all of it is caught. Double-click the fader to reset it.',
        'It sets how far above the learned noise a sound must be to be kept. Raise it if some noise still comes through or the NOISE fader stops short. Lower it if quiet parts of the voice are being removed.',
        'Together with the NOISE fader it decides how far the noise goes down: at 0 dB the noise stops well short of a deep setting, at +6 dB and above it follows the fader.',
      ],
      range: '−6 to +12 dB',
      default: '+3 dB',
    },
    {
      label: 'NOISE (fader)',
      shot: 'reduction',
      text: 'The first fader beside the display: how far the noise is turned down, and only the noise — the echo has its own depth on the ECHO fader; its setting shows above it. The RESULT card, below the faders, shows where the noise actually ends up at these settings.',
      details: [
        'Lower on the fader (a higher number) removes more noise. Past about 20 dB the voice can start to sound thin or watery.',
        'The NOISE and REACHED rows of the RESULT card are measured, not worked out from the fader: where the noise ends up, and how much of the depth the fader asked for it actually got ("36 of 50 dB"). The fader is how deep the noise may go; THRESH decides how much of the sound counts as noise. At a low THRESH the louder noise is left alone, so a deep setting is not reached and the second line turns amber; raise THRESH to go deeper.',
      ],
      range: '0 to 60 dB',
      default: '12 dB',
    },
    {
      label: 'REVERB',
      shot: 'distance',
      text: 'The fader between NOISE and ECHO: how much of the room’s reverberation is taken off the voice while it speaks, so a voice recorded a little far from the mic sounds closer. At 0 the room is left alone.',
      details: [
        'Lower on the fader (a higher number) takes more: each step takes 0.4 dB more of the reverberation, so 25 takes 10 dB, 50 takes 20 dB and 100 takes 40 dB.',
        'It learns how the room rings as the file plays, from the sound itself, so there is nothing to set up. It takes a second or two to settle when playback starts or jumps; Apply starts a few seconds early so the whole selection is treated alike.',
        'REVERB works on the room under the voice and ECHO on the tail after each word. They work well together: REVERB for distance, ECHO for the gaps.',
        'Too much can thin the voice. Use DELTA to hear what it takes: if you hear the voice in it, back off.',
      ],
      range: '0 to 100',
      default: '0',
    },
    {
      label: 'ECHO',
      shot: 'room',
      text: 'The last fader: how much of the room’s echo tail is turned down, the sound that hangs on after each word. At 0 the echo is left alone.',
      details: [
        'Lower on the fader (a higher number) takes more of the tail. At 50 it takes what the plugin predicts the room left behind; at 100, three times that, and at 25 a third. More takes more of the voice too, and the VOICE row shows it.',
        'The prediction needs to know how long the room rings. The plugin measures that from the file, where words stop abruptly; the ECHO row’s tooltip says what it found. A file with few clear word endings is given 0.4 s, a typical small room.',
        'It shortens the late echo, after about the first 50 ms. The first reflections, which give a voice its boxy “in a room” colour, arrive with the voice and stay; an EQ is the tool for that colour.',
        'It has its own depth, separate from the NOISE fader’s: the further down ECHO goes, the deeper the echo may be cut (20 dB at 50, 40 at 100), whatever NOISE is set to. Most of what ECHO takes, it takes by 50; the bottom of the fader adds a little more echo for a little more voice.',
      ],
      range: '0 to 100',
      default: '0',
    },
    {
      label: 'Echo',
      shot: 'room-result',
      text: 'The ECHO row of the RESULT card: how far the room’s echo tail comes down at these settings, measured on the same sample as the VOICE row, as taken of reachable: what these settings take off the echo moments, of what ECHO 100 would. With ECHO at 0 it still reads, so you can see what is there to take (the little it shows then is the noise cut).',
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
    'The profile is kept for each open file, so every tab is cleaned with its own noise, and so is the room’s measured decay for ECHO.',
    'REVERB works best on the raw recording: put SoftRoom Denoiser before any compressor or other denoiser in the chain, since it models a room that does not change.',
    'Everything runs on your device. Nothing is uploaded.',
  ],
}
