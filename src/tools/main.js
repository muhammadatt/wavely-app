/**
 * Entry for the task landing pages (`tools/index.html`, served at `/tools/`
 * and `/tools/<slug>/`). A separate Vite entry, like the effect pages: it
 * loads its content and the before / after player, never the editor.
 */
import { createApp } from 'vue'
import ToolApp from './ToolApp.vue'
import { captureAttribution } from '../platform/attribution.js'

// Where this visit came from, for a signup later in it (src/platform/attribution.js).
captureAttribution()

createApp(ToolApp).mount('#tools')
