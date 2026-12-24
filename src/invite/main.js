/**
 * Entry for the personal invite page (`hi/index.html`, served at
 * `/hi/@<handle>`). A separate Vite entry like the effect and listen pages: it
 * loads the invite, the sign-up and a before / after player, never the editor.
 */
import { createApp } from 'vue'
import InviteApp from './InviteApp.vue'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from, for the signup it exists for
// (src/platform/attribution.js). The landing path (/hi/@handle) records the
// invite; `utm_medium=invite` marks the visit as one, whatever the referrer
// (a copied link from a Shorts comment arrives with none).
const href = new URL(globalThis.location.href)
if (!href.searchParams.has('utm_medium')) href.searchParams.set('utm_medium', 'invite')
captureAttribution({ href: href.toString() })

createApp(InviteApp).mount('#invite')
