import { createApp } from 'vue'
import './assets/main.css'
import './components/modula/modula.css'
import App from './App.vue'
import { captureAttribution } from './platform/attribution.js'

// Where this visit came from, for a signup later in it (src/platform/attribution.js).
captureAttribution()

createApp(App).mount('#app')
