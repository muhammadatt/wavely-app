/**
 * Entry for the task landing pages (`tools/index.html`, served at `/tools/`
 * and `/tools/<slug>/`). A separate Vite entry, like the effect pages: it
 * loads its content and the before / after player, never the editor.
 */
import { createApp } from 'vue'
import ToolApp from './ToolApp.vue'

createApp(ToolApp).mount('#tools')
