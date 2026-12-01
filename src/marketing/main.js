/**
 * Entry for the effect marketing pages (`effects/index.html`, served at
 * `/effects/` and `/effects/<slug>/`). A separate Vite entry, like the help
 * pages: a product page loads its content and its player, never the editor.
 */
import { createApp } from 'vue'
import MarketingApp from './MarketingApp.vue'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from, for a signup later in it (src/platform/attribution.js).
captureAttribution()

createApp(MarketingApp).mount('#marketing')
