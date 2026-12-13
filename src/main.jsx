import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
// Fonts and icons ship with the app, so the iPhone app never waits for another site.
import '@fontsource/plus-jakarta-sans/300.css'
import '@fontsource/plus-jakarta-sans/400.css'
import '@fontsource/plus-jakarta-sans/500.css'
import '@fontsource/plus-jakarta-sans/600.css'
import '@fontsource/plus-jakarta-sans/700.css'
import '@fontsource/plus-jakarta-sans/800.css'
import '@tabler/icons-webfont/dist/tabler-icons.min.css'
import './index.css'
import './appshell.css'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { installGlobalErrorReporting } from './lib/reportError'
import { installRecentErrorCapture } from './lib/recentErrors'
import { initNativeKeyboard } from './lib/nativeKeyboard'
import { initHaptics } from './lib/haptics'
import { initSwipeBack } from './lib/swipeBack'
import { initLocalNotifications } from './lib/localNotifications'
import { initTelemetry } from './lib/telemetry'

// The bare `<script>` vite-plugin-pwa injects automatically only calls
// navigator.serviceWorker.register() — it has no idea a new version ever
// shipped, so it can't do anything about it. This is what actually detects
// an update and reloads once the new worker (which now skips waiting
// immediately — see src/sw.js) takes over, which is the piece
// `registerType: 'autoUpdate'` needs to mean anything in practice.
registerSW({ immediate: true })
installGlobalErrorReporting()
installRecentErrorCapture()
initNativeKeyboard()
initHaptics()
initSwipeBack()
initLocalNotifications()
initTelemetry()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
