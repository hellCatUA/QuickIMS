<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { get, post } from '@/lib/api'
import { clearSignedOut, isSignedOut, safeNext } from '@/lib/signin'
import { standaloneUrl } from '@/lib/embedded'
import { newAttempt } from '@/lib/handoff'
import { sameSite } from '@/lib/site'
import { loadBootstrap, store } from '@/lib/store'

// With "Sign in automatically" the page waits this long before it goes to single sign-on, with a
// "Sign in with a local account" button: the local administrator (the way in when single sign-on
// breaks) stays reachable without typing an address.
const AUTO_DELAY_MS = 1500
// Inside a frame on another site (Nextcloud's External sites) single sign-on runs in a pop-up window: the
// browser does not send Nextcloud's SameSite=Lax session cookie inside a cross-site frame, so Nextcloud would
// show its login page there. The window is a top-level page; at its end it posts a one-time code to this
// frame, which exchanges it - with the secret only this page knows (lib/handoff.js) - for its own session
// (backend auth/handoff.py). A pop-up needs a click: no automatic sign-in then. A frame on the same site as
// Nextcloud (a sub-domain) gets the cookie and signs in in place, automatically as before.
// The server also says how far the window got: window.open() returns null both for a blocked pop-up and for a
// window the browser cuts off from this page (Nextcloud sending Cross-Origin-Opener-Policy: same-origin), and a
// window cut off on the way (same-origin-allow-popups on Nextcloud's pages) looks closed from here.
const WINDOW_NAME = 'qims-sso'
const HANDOFF_MESSAGE = 'qims-sso-handoff'
const BLOCKED_AFTER_MS = 3000 // no request from the window by then: the browser blocked it
const GRACE_MS = 2500 // the window signed in (or failed) but its message did not come
const POLL_FOR_MS = 15 * 60 * 1000 // the window's login cookie lasts as long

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
// the sign-in window inside a frame: '' | 'checking' | 'open' | 'blocked' | 'closed' | 'detached' | 'finishing'
const windowState = ref('')
const windowError = ref(null) // { code, text } from the sign-in window or the exchange
// signed in, but the browser did not keep the session cookie (blocked inside the frame, HE-6)
const cookieBlocked = ref(false)
// the current sign-in through the window: { secret, proof, win, started, doneAt, failedAt, blocked, timer }
let attempt = null
const canShowWindow = ref(false)
// sign in through the window: inside a frame unless the frame is known to be on the same site as its parents
const useWindow = ref(store.embedded)

const next = computed(() => safeNext(route.query.next))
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
function stopAttempt() {
  if (attempt) clearTimeout(attempt.timer)
  attempt = null
  canShowWindow.value = false
}
function openSignInWindow() {
  resetMessages()
  stopAttempt()
  // where QuickIMS goes in a tab of its own, should the window not find this frame (its fallback link)
  const target = new URL(standaloneUrl(next.value))
  const a = { ...newAttempt(), win: null, started: Date.now(), doneAt: 0, failedAt: 0, blocked: false, timer: null }
  attempt = a
  a.win = window.open(
    `/auth/login?handoff=1&proof=${a.proof}&next=${encodeURIComponent(target.pathname + target.search)}`,
    WINDOW_NAME,
    windowFeatures(),
  )
  windowState.value = a.win ? 'open' : 'checking'
  canShowWindow.value = !!a.win
  try {
    a.win?.focus()
  } catch {
    /* another site's page by now */
  }
  a.timer = setTimeout(() => pollWindow(a), 400)
}
// How far the window got, from the server: for a window that cannot report back to this page.
async function pollWindow(a) {
  if (a !== attempt) return
  let st = null
  try {
    st = await get(`/api/auth/handoff/status?proof=${a.proof}`)
  } catch {
    /* not reachable for a moment: ask again */
  }
  if (a !== attempt) return
  const now = Date.now()
  const state = st?.state || 'unknown'
  if (a.win?.closed && windowState.value === 'open' && state !== 'done' && state !== 'failed') {
    // A window cut off on its way through Nextcloud looks closed from here, within a second or so of opening;
    // nobody closes it that fast. Later, closed is closed (and a sign-in that still arrives says otherwise).
    // Signed in or failed: the window closed itself after its message, or the grace below decides.
    windowState.value = now - a.started < BLOCKED_AFTER_MS && state === 'opened' ? 'detached' : 'closed'
    canShowWindow.value = false
  }
  if (state === 'failed') {
    a.failedAt ||= now
    if (now - a.failedAt >= GRACE_MS) {
      stopAttempt()
      windowState.value = ''
      windowError.value = { code: String(st.error || 'sso_failed'), text: String(st.detail || 'Sign-in failed.') }
      return
    }
  } else if (state === 'done') {
    a.doneAt ||= now
    if (now - a.doneAt >= GRACE_MS) {
      stopAttempt()
      windowState.value = 'detached'
      return
    }
  } else if (state === 'opened' && !a.win && (windowState.value === 'checking' || windowState.value === 'blocked')) {
    // opened although window.open() gave nothing: cut off from this page at once - unless it opened only
    // later, after the user allowed the blocked pop-up
    windowState.value = a.blocked ? 'open' : 'detached'
  } else if (state === 'unknown' && windowState.value === 'checking' && now - a.started >= BLOCKED_AFTER_MS) {
    windowState.value = 'blocked'
    a.blocked = true
  }
  if (now - a.started > POLL_FOR_MS) return stopAttempt()
  a.timer = setTimeout(() => pollWindow(a), now - a.started < 120000 && windowState.value !== 'closed' ? 1000 : 4000)
}
function showSignInWindow() {
  try {
    attempt?.win?.focus()
  } catch {
    /* ignore */
  }
}
async function onMessage(event) {
  const a = attempt
  if (!a || event.origin !== location.origin) return
  const data = event.data
  if (!data || typeof data !== 'object' || data.type !== HANDOFF_MESSAGE) return
  // this page's window: by the proof it carries, or - an error found before the window knew it - by its handle
  if (data.proof ? data.proof !== a.proof : !a.win || event.source !== a.win) return
  stopAttempt()
  if (data.error) {
    windowState.value = ''
    windowError.value = { code: String(data.error), text: String(data.detail || `Sign-in failed (${data.error})`) }
    return
  }
  if (typeof data.code !== 'string') return
  windowState.value = 'finishing'
  busy.value = true
  try {
    await post('/api/auth/handoff', { code: data.code, secret: a.secret })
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
  stopAttempt()
  window.removeEventListener('message', onMessage)
})

async function login() {
  stopAuto()
  stopAttempt()
  windowState.value = ''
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
      <div v-if="windowState === 'checking'" class="notice info small" data-testid="login-window-checking">
        <Icon name="sync" size="sm" class="spin" /><div>Opening the sign-in window…</div>
      </div>
      <div v-if="windowState === 'blocked'" class="notice warn small" data-testid="login-window-blocked">
        <Icon name="alert-outline" size="sm" />
        <div>The browser blocked the sign-in window. Allow pop-ups for {{ host }} and sign in again, or
          <a href="#" @click.prevent="openStandalone">open QuickIMS in its own tab</a>.</div>
      </div>
      <div v-if="windowState === 'detached'" class="notice warn small" data-testid="login-window-detached">
        <Icon name="alert-outline" size="sm" />
        <div>The sign-in window cannot pass the sign-in to this page - most likely Nextcloud's server sends a
          Cross-Origin-Opener-Policy header, which cuts sign-in windows off. Use QuickIMS in that window, or
          <a href="#" @click.prevent="openStandalone">open QuickIMS in its own tab</a>.</div>
      </div>
      <div v-if="windowState === 'open'" class="notice info small" data-testid="login-window-open">
        <Icon name="open-in-new" size="sm" />
        <div>Finish signing in in the window that opened.<template v-if="canShowWindow"> <a href="#" @click.prevent="showSignInWindow">Show it</a></template></div>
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
