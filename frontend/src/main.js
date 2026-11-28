import { bootDone } from './lib/bootguard' // first: a notice instead of a blank page if starting fails
import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import './styles.css'
import { setUnauthorizedHandler } from './lib/api'
import { applyTheme } from './lib/ui'
import { setFallbackHandler } from './lib/scanner/bus'
import { installWedge } from './lib/scanner/wedge'
import { installSerial } from './lib/scanner/serial'
import { installHoneywell, installScannerFeedback } from './lib/scanner/honeywell'
import { loadQueue, startAutoSync } from './lib/offline/queue'
import { loadIndexFromCache } from './lib/offline/codeindex'
import { clearSession, store } from './lib/store'
import { isFramed } from './lib/embedded'
import { isSignedOut } from './lib/signin'

// Embedded mode only inside a frame: a top-level tab opened at the External sites URL (?embedded=1) is a
// normal tab (store.js also reads that parameter, which is only right while framed).
store.embedded = isFramed()
applyTheme()
installWedge()
installSerial()
installHoneywell()
installScannerFeedback()
loadQueue().then(startAutoSync)
loadIndexFromCache()

// A scan on a screen that does not handle scans opens the result page.
setFallbackHandler(({ value }) => {
  router.push({ name: 'scan', query: { code: value } })
})

setUnauthorizedHandler(() => {
  // after Sign out the app is on its way to /login?manual=1: a late 401 must not replace that address
  if (router.currentRoute.value.meta.public || isSignedOut()) return
  clearSession()
  router.push({ name: 'login', query: { next: router.currentRoute.value.fullPath } })
})

// /sw is /sw.js served without the file extension, so a reverse-proxy cache for *.js files (Nginx Proxy
// Manager's "Cache Assets") never keeps an old service worker after an update.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw').catch(() => {}))
}

createApp(App).use(router).mount('#app')
bootDone()
