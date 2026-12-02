/**
 * Entry for the standalone help pages (`help/index.html`, served at `/help/`
 * and `/help/<window-id>/`). A separate Vite entry so a help tab loads only the
 * help content and this page — never the editor, its stylesheet or its audio
 * engine.
 */
import { createApp } from 'vue'
import HelpApp from './HelpApp.vue'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from, for a signup later in it (src/platform/attribution.js).
captureAttribution()

createApp(HelpApp).mount('#help')
