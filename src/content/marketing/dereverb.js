export default {
  feature: 'dereverb',
  eyebrow: 'Reverb reduction',
  headline: 'Take the room off the voice, so it sounds closer to the mic.',
  pitch: [
    'For a voice recorded in an untreated room, a kitchen or a live space: it turns down the reverb that rings around every word and leaves the voice itself alone.',
  ],
  description: 'Reduce room reverb on voice recordings in your browser: a closer, drier voice from an untreated room, with a live preview. Nothing uploaded.',
  overviewTitle: 'A closer voice from an echoey room',
  overview: [
    'A voice recorded in an untreated room arrives with the room attached: every word rings on into the next one and into the pauses, and the voice sounds far from the mic. DeReverb predicts that ring from what the voice has just said and takes it out, under the words as well as between them, so the voice sounds closer and drier.',
    'It does one job, the reverb, and touches nothing else: no noise reduction, no EQ. If the recording also has hiss or a fan under it, Room Denoise has the same reverb reduction as its REVERB fader, beside its noise controls. DeReverb learns the room as the audio plays, so you hear the result in real time.',
  ],
  features: [
    { title: 'A closer voice', text: 'the room’s ring taken off the voice' },
    { title: 'Under the words too', text: 'reverb removed while the voice speaks, not only in the pauses' },
    { title: 'Voice left alone', text: 'no EQ, no gate, no noise reduction' },
    { title: 'Learns the room', text: 'from the audio as it plays, with nothing to set up' },
    { title: 'One control', text: 'Mix blends some of the room back in' },
    { title: 'Hear what it removes', text: 'DELTA plays only the reverb being taken out' },
    { title: 'Real-time preview', text: 'hear the result as it plays' },
    { title: 'Mono or stereo', text: 'the two channels stay in step' },
    { title: 'Works in the chain', text: 'put it first, before noise reduction and compression' },
    { title: 'Nothing uploaded', text: 'every step runs in your browser' },
  ],
  samples: [
    {
      id: 'echo',
      title: 'Voice in an echoey room',
      text: 'The ring after each word is shorter and the voice sounds nearer the mic.',
      settings: {},
      setting: 'Factory default (Mix 100 %)',
      brief: '10–30 s of speech recorded in an untreated, reverberant room. Untreated.',
    },
  ],
  hotspots: [
    { shot: 'in-meter' },
    { shot: 'mix' },
    { shot: 'out-meter' },
  ],
  specs: [
    { label: 'Method', value: 'Online weighted prediction error (WPE) dereverberation' },
    { label: 'Best on', value: 'Voice in an untreated room, a kitchen or a live space' },
    { label: 'Leaves', value: 'Early reflections that arrive with the voice, and any noise (use Room Denoise)' },
    { label: 'Controls', value: 'Mix' },
    { label: 'Preview', value: 'Real time, while you play' },
    { label: 'Works with', value: 'WAV, FLAC, MP3, AIFF, M4A — mono or stereo' },
  ],
}
