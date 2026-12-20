/**
 * The onboarding's "What are you working on?" choices (the light-direction
 * canvas's onboarding board). The id is kept in the account's user metadata as
 * `use_case` (InviteApp.vue), for opening the effects that suit the work first.
 */
export const USE_CASES = Object.freeze([
  { id: 'audiobook', title: 'Audiobooks', text: 'Chapters for ACX and other stores' },
  { id: 'podcast', title: 'Podcasts', text: 'Interviews, solo shows, two-host episodes' },
  { id: 'voiceover', title: 'Voice-over', text: 'Ads, e-learning, character reads' },
  { id: 'other', title: 'Music and other', text: 'Vocals, demos, anything else' },
])
