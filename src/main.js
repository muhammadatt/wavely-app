import { createApp } from 'vue'
import './assets/main.css'
import './components/modula/modula.css'
import App from './App.vue'
import { captureAttribution } from './platform/attribution.js'
import { inviteForward } from './invite/pendingInvite.js'
import { AUTH_POPUP_NAME } from './auth/popupName.js'

// An invite sign-up's email link that Supabase sent here instead of to the
// invite page (src/invite/pendingInvite.js). Not in the sign-in popup, which
// only has to finish and close.
const invite = window.name === AUTH_POPUP_NAME ? null : inviteForward(window.location.href)
if (invite) {
  window.location.replace(invite)
} else {
  // Where this visit came from, for a signup later in it (src/platform/attribution.js).
  captureAttribution()

  createApp(App).mount('#app')
}
