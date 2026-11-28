<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { get, post } from '@/lib/api'
import { clearSignedOut, isSignedOut } from '@/lib/signin'
import { standaloneUrl } from '@/lib/embedded'
import { sameSite } from '@/lib/site'
import { loadBootstrap, store } from '@/lib/store'

// With "Sign in automatically" the page waits this long before it goes to single sign-on, with a
// "Sign in with a local account" button: the local administrator (the way in when single sign-on
// breaks) stays reachable without typing an address.
const AUTO_DELAY_MS = 1500
// Inside a frame on another site (Nextcloud's External sites) single sign-on runs in a pop-up window: the
// browser does not send Nextcloud's SameSite=Lax session cookie inside a cross-site frame, so Nextcloud would
// show its login page there. The window is a top-level page; at its end it posts a one-time code to this
// frame, which exchanges it for its own session (backend auth/handoff.py). A pop-up needs a click: no
// automatic sign-in then. A frame on the same site as Nextcloud (a sub-domain) gets the cookie and signs in
// in place, automatically as before.
const WINDOW_NAME = 'qims-sso'
const HANDOFF_MESSAGE = 'qims-sso-handoff'

const route = useRoute()
const router = useRouter()
const cfg = ref(null)
const username = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')
const offline = ref(false)
// after Sign out (this tab): no automatic sign-in, which would sign the user straight back in
const signedOut = ref(isSignedOut())
const autoPending = ref(false)
let autoTimer = null
// the sign-in window inside a frame: '' | 'open' | 'blocked' | 'closed' | 'finishing'
const windowState = ref('')
const windowError = ref(null) // { code, text } from the sign-in window or the exchange
// signed in, but the browser did not keep the session cookie (blocked inside the frame, HE-6)
const cookieBlocked = ref(false)
let signInWindow = null
let windowTimer = null
// sign in through the window: inside a frame unless the frame is known to be on the same site as its parents
const useWindow = ref(store.embedded)

const next = computed(() => {
  const n = route.query.next
  return typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/login') ? n : '/'
})
const manual = computed(() => !!route.query.manual)
const ssoError = computed(() => route.query.detail || (route.query.error ? `Sign-in failed (${route.query.error})` : ''))
const host = location.host
const cookieMissing = computed(() => route.query.error === 'login_cookie_missing' || windowError.value?.code === 'login_cookie_missing')

function stopAuto() {
  clearTimeout(autoTimer)
  autoTimer = null
  autoPending.value = false
}
function resetMessages() {
  error.value = ''
  windowError.value = null
  cookieBlocked.value = false
}
function sso() {
  stopAuto()
  clearSignedOut()
  if (useWindow.value) return openSignInWindow()
  location.href = `/auth/login?next=${encodeURIComponent(next.value)}`
}

// Is this frame on the same site as every page around it? The browser names them in location.ancestorOrigins
// (not Firefox, and "null" where a parent hides its address); else the sites allowed to embed QuickIMS count.
async function frameOnSameSite() {
  const named = [...(location.ancestorOrigins || [])]
  const parents = named.length && !named.includes('null') ? named : cfg.value?.embedders || []
  if (!parents.length) return false
  try {
    for (const origin of parents) if ((await sameSite(location.origin, origin)) !== true) return false
    return true
  } catch {
    return false
  }
}

// ---- single sign-on in a pop-up window (inside a frame) ------------------------------------------------
function windowFeatures() {
  const w = 520
  const h = 680
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2))
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 3))
  return `popup,width=${w},height=${h},left=${left},top=${top}`
}
function forgetWindow() {
  clearInterval(windowTimer)
  windowTimer = null
  signInWindow = null
}
function openSignInWindow() {
  resetMessages()
  // where QuickIMS goes in a tab of its own, should the window not find this frame (its fallback link)
  const target = new URL(standaloneUrl(next.value))
  const win = window.open(`/auth/login?handoff=1&next=${encodeURIComponent(target.pathname + target.search)}`, WINDOW_NAME, windowFeatures())
  if (!win) {
    forgetWindow()
    windowState.value = 'blocked'
    return
  }
  signInWindow = win
  windowState.value = 'open'
  try {
    win.focus()
  } catch {
    /* another site's page by now */
  }
  clearInterval(windowTimer)
  windowTimer = setInterval(() => {
    if (signInWindow && signInWindow.closed) {
      forgetWindow()
      if (windowState.value === 'open') windowState.value = 'closed'
    }
  }, 500)
}
function showSignInWindow() {
  try {
    signInWindow?.focus()
  } catch {
    /* ignore */
  }
}
async function onMessage(event) {
  // only the window this page opened, on QuickIMS's own origin
  if (!signInWindow || event.source !== signInWindow || event.origin !== location.origin) return
  const data = event.data
  if (!data || typeof data !== 'object' || data.type !== HANDOFF_MESSAGE) return
  forgetWindow()
  if (data.error) {
    windowState.value = ''
    windowError.value = { code: String(data.error), text: String(data.detail || `Sign-in failed (${data.error})`) }
    return
  }
  if (typeof data.code !== 'string') return
  windowState.value = 'finishing'
  busy.value = true
  try {
    await post('/api/auth/handoff', { code: data.code })
    await finishSignIn()
  } catch (e) {
    windowError.value = { code: 'handoff', text: e.message }
  } finally {
    busy.value = false
    windowState.value = ''
  }
}

// After a sign-in: the app, or - when the browser did not keep the session cookie - why not.
async function finishSignIn() {
  clearSignedOut()
  if (!(await loadBootstrap())) {
    cookieBlocked.value = true
    return
  }
  router.replace(next.value)
}

async function useLocalAccount() {
  stopAuto()
  await router.replace({ query: { ...route.query, manual: '1' } })
  await nextTick()
  document.getElementById('u')?.focus()
}

onMounted(async () => {
  window.addEventListener('message', onMessage)
  let me = null
  try {
    ;[cfg.value, me] = await Promise.all([get('/api/auth/config'), get('/api/me').catch(() => null)])
  } catch {
    offline.value = true
    return
  }
  // Already signed in (a bookmarked /login, an error page of single sign-on, an old tab): go on. This
  // page has no CSRF token, and signing in once more is not what was meant.
  if (me) return router.replace(next.value)
  if (!cfg.value.setup_completed && !cfg.value.sso.enabled) {
    const st = await get('/api/setup/status').catch(() => null)
    if (st && !st.has_admin) return router.replace({ name: 'setup' })
  }
  if (store.embedded && cfg.value.sso.enabled) useWindow.value = !(await frameOnSameSite())
  if (cfg.value.sso.auto_login && !route.query.error && !manual.value && !signedOut.value && !useWindow.value) {
    if (!cfg.value.local_login) return sso()
    autoPending.value = true
    autoTimer = setTimeout(sso, AUTO_DELAY_MS)
  }
})
onBeforeUnmount(() => {
  stopAuto()
  forgetWindow()
  window.removeEventListener('message', onMessage)
})

async function login() {
  stopAuto()
  busy.value = true
  resetMessages()
  try {
    await post('/api/auth/login', { username: username.value, password: password.value })
    await finishSignIn()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
function openStandalone() {
  window.open(standaloneUrl(next.value), '_blank', 'noopener')
}
</script>

<template>
  <div style="min-height: 100vh; display: grid; place-items: center; padding: 1rem">
    <div class="card" style="width: min(400px, 100%)">
      <div class="row mb"><img src="/icon.svg" alt="" width="36" height="36" /><h1 class="mb0">{{ cfg?.org_name || 'QuickIMS' }}</h1></div>
      <div v-if="offline" class="notice warn"><Icon name="cloud-off-outline" /> The server cannot be reached. Check the connection and reload.</div>
      <div v-if="signedOut && !ssoError" class="notice ok small" data-testid="login-signed-out">
        <Icon name="check-circle-outline" size="sm" />
        <div>You have been signed out.<template v-if="cfg?.sso.enabled"> Single sign-on keeps its own session (in Nextcloud, for example): on a shared device, sign out there as well.</template></div>
      </div>
      <div v-if="ssoError" class="notice error small"><Icon name="alert-circle" size="sm" /><div>{{ ssoError }}</div></div>
      <div v-if="windowError" class="notice error small" data-testid="login-window-error"><Icon name="alert-circle" size="sm" /><div>{{ windowError.text }}</div></div>
      <div v-if="store.embedded && cookieMissing" class="notice info small">
        <div>Sign-in inside Nextcloud needs cookies for this site. <a href="#" @click.prevent="openStandalone">Open QuickIMS in its own tab</a>.</div>
      </div>
      <div v-if="cookieBlocked" class="notice warn small" data-testid="login-cookie-blocked">
        <Icon name="alert-outline" size="sm" />
        <div v-if="store.embedded">Signed in, but the browser does not keep QuickIMS's cookies inside Nextcloud, so the sign-in does not last here.
          <a href="#" @click.prevent="openStandalone">Open QuickIMS in its own tab</a>.</div>
        <div v-else>Signed in, but the browser did not keep the session cookie. Allow cookies for this site, then sign in again.</div>
      </div>
      <div v-if="windowState === 'blocked'" class="notice warn small" data-testid="login-window-blocked">
        <Icon name="alert-outline" size="sm" />
        <div>The browser blocked the sign-in window. Allow pop-ups for {{ host }} and sign in again, or
          <a href="#" @click.prevent="openStandalone">open QuickIMS in its own tab</a>.</div>
      </div>
      <div v-if="windowState === 'open'" class="notice info small" data-testid="login-window-open">
        <Icon name="open-in-new" size="sm" />
        <div>Finish signing in in the window that opened. <a href="#" @click.prevent="showSignInWindow">Show it</a></div>
      </div>
      <div v-if="windowState === 'closed'" class="notice info small" data-testid="login-window-closed">
        <Icon name="alert-outline" size="sm" /><div>The sign-in window was closed before the sign-in finished.</div>
      </div>
      <template v-if="cfg">
        <div v-if="autoPending" class="notice info small" data-testid="login-auto">
          <Icon name="sync" size="sm" class="spin" /><div>Signing in automatically…</div>
        </div>
        <button v-if="cfg.sso.enabled" class="btn primary large block" :class="{ mb: !useWindow }" type="button" :disabled="busy" data-testid="login-sso" @click="sso">
          <Icon name="login-variant" /> {{ cfg.sso.label || 'Sign in' }}
        </button>
        <p v-if="cfg.sso.enabled && useWindow" class="center muted small" style="margin: 0.4rem 0 1rem" data-testid="login-sso-window-hint">Opens a small sign-in window.</p>
        <button v-if="autoPending" class="btn block" type="button" data-testid="login-use-local" @click="useLocalAccount">
          <Icon name="account" /> Sign in with a local account
        </button>
        <form v-else-if="cfg.local_login" data-testid="login-local" @submit.prevent="login">
          <div v-if="cfg.sso.enabled" class="center muted small mb">or with a local account</div>
          <div class="field"><label for="u">Username</label><input id="u" v-model="username" autocomplete="username" autocapitalize="off" required /></div>
          <div class="field"><label for="p">Password</label><input id="p" v-model="password" type="password" autocomplete="current-password" required /></div>
          <div v-if="error" class="error small mb">{{ error }}</div>
          <button class="btn block" :class="{ primary: !cfg.sso.enabled }" :disabled="busy" type="submit">Sign in</button>
        </form>
        <p v-if="!cfg.sso.enabled && !cfg.local_login" class="muted">No sign-in method is enabled. An administrator can re-enable local sign-in with the LOCAL_LOGIN=true environment variable.</p>
        <p v-if="!cfg.setup_completed" class="small muted mt">First time here? <RouterLink to="/setup">Run the setup</RouterLink></p>
      </template>
    </div>
  </div>
</template>
