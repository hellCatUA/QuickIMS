<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { get, post } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'

const route = useRoute()
const router = useRouter()
const cfg = ref(null)
const username = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')
const offline = ref(false)

const next = computed(() => {
  const n = route.query.next
  return typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : '/'
})
const ssoError = computed(() => route.query.detail || (route.query.error ? `Sign-in failed (${route.query.error})` : ''))

function sso() {
  location.href = `/auth/login?next=${encodeURIComponent(next.value)}`
}

onMounted(async () => {
  try {
    cfg.value = await get('/api/auth/config')
  } catch {
    offline.value = true
    return
  }
  if (!cfg.value.setup_completed && !cfg.value.sso.enabled) {
    const st = await get('/api/setup/status').catch(() => null)
    if (st && !st.has_admin) return router.replace({ name: 'setup' })
  }
  if (cfg.value.sso.auto_login && !route.query.error && !route.query.manual) sso()
})

async function login() {
  busy.value = true
  error.value = ''
  try {
    await post('/api/auth/login', { username: username.value, password: password.value })
    await loadBootstrap()
    router.replace(next.value)
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
function openStandalone() {
  window.open(location.origin + next.value, '_blank', 'noopener')
}
</script>

<template>
  <div style="min-height: 100vh; display: grid; place-items: center; padding: 1rem">
    <div class="card" style="width: min(400px, 100%)">
      <div class="row mb"><img src="/icon.svg" alt="" width="36" height="36" /><h1 class="mb0">{{ cfg?.org_name || 'QuickIMS' }}</h1></div>
      <div v-if="offline" class="notice warn"><Icon name="cloud-off-outline" /> The server cannot be reached. Check the connection and reload.</div>
      <div v-if="ssoError" class="notice error small"><Icon name="alert-circle" size="sm" /><div>{{ ssoError }}</div></div>
      <div v-if="store.embedded && route.query.error === 'login_cookie_missing'" class="notice info small">
        <div>Sign-in inside Nextcloud needs cookies for this site. <a href="#" @click.prevent="openStandalone">Open QuickIMS in its own tab</a>.</div>
      </div>
      <template v-if="cfg">
        <button v-if="cfg.sso.enabled" class="btn primary large block mb" type="button" @click="sso">
          <Icon name="login-variant" /> {{ cfg.sso.label || 'Sign in' }}
        </button>
        <form v-if="cfg.local_login" @submit.prevent="login">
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
