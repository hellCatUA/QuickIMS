<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { get, post } from '@/lib/api'
import { clearSignedOut, isSignedOut } from '@/lib/signin'
import { standaloneUrl } from '@/lib/embedded'
import { loadBootstrap, store } from '@/lib/store'

// With "Sign in automatically" the page waits this long before it goes to single sign-on, with a
// "Sign in with a local account" button: the local administrator (the way in when single sign-on
// breaks) stays reachable without typing an address - also inside Nextcloud, which has no address bar.
const AUTO_DELAY_MS = 1500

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

const next = computed(() => {
  const n = route.query.next
  return typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/login') ? n : '/'
})
const manual = computed(() => !!route.query.manual)
const ssoError = computed(() => route.query.detail || (route.query.error ? `Sign-in failed (${route.query.error})` : ''))

function stopAuto() {
  clearTimeout(autoTimer)
  autoTimer = null
  autoPending.value = false
}
function sso() {
  stopAuto()
  clearSignedOut()
  location.href = `/auth/login?next=${encodeURIComponent(next.value)}`
}
async function useLocalAccount() {
  stopAuto()
  await router.replace({ query: { ...route.query, manual: '1' } })
  await nextTick()
  document.getElementById('u')?.focus()
}

onMounted(async () => {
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
  if (cfg.value.sso.auto_login && !route.query.error && !manual.value && !signedOut.value) {
    if (!cfg.value.local_login) return sso()
    autoPending.value = true
    autoTimer = setTimeout(sso, AUTO_DELAY_MS)
  }
})
onBeforeUnmount(stopAuto)

async function login() {
  stopAuto()
  busy.value = true
  error.value = ''
  try {
    await post('/api/auth/login', { username: username.value, password: password.value })
    clearSignedOut()
    await loadBootstrap()
    router.replace(next.value)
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
      <div v-if="store.embedded && route.query.error === 'login_cookie_missing'" class="notice info small">
        <div>Sign-in inside Nextcloud needs cookies for this site. <a href="#" @click.prevent="openStandalone">Open QuickIMS in its own tab</a>.</div>
      </div>
      <template v-if="cfg">
        <div v-if="autoPending" class="notice info small" data-testid="login-auto">
          <Icon name="sync" size="sm" class="spin" /><div>Signing in automatically…</div>
        </div>
        <button v-if="cfg.sso.enabled" class="btn primary large block mb" type="button" data-testid="login-sso" @click="sso">
          <Icon name="login-variant" /> {{ cfg.sso.label || 'Sign in' }}
        </button>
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
