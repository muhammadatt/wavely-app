/**
 * Entry for the shared before / after page (`s/index.html`, served at
 * `/s/<id>`). A separate Vite entry like the effect pages: it loads the share,
 * the A/B player and a Supabase client, never the editor.
 */
import { createApp } from 'vue'
import ListenApp from './ListenApp.vue'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from (a share link is posted elsewhere, so this page is
// often the first one), for a signup later in it (src/platform/attribution.js).
captureAttribution()

createApp(ListenApp).mount('#listen')
