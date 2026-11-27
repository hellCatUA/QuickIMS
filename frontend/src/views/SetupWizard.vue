<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { get, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { copyText, toast, toastError } from '@/lib/ui'

const router = useRouter()
const step = ref(0)
const status = ref(null)
const busy = ref(false)
const err = ref('')
const sys = ref(null)

const admin = reactive({ token: '', username: 'admin', password: '', password2: '', display_name: '' })
const urls = reactive({ org_name: 'QuickIMS', public_url: '', nextcloud_url: '' })
const sso = reactive({
  provider: 'oidc', client_id: '', client_secret: '', scopes: 'openid profile email groups', discovery: '', issuer: '',
  admin_groups: 'admin', editor_groups: '', default_role: 'viewer', auto_login: true, button: 'Sign in with Nextcloud',
})
const printer = reactive({ name: 'Bixolon', host: '', port: 9100, dpi: 203, media: 'gap' })
const testResult = ref(null)
const printerId = ref(null)

const STEPS = ['Administrator', 'Addresses', 'Sign-in', 'Label printer', 'Finish']

onMounted(async () => {
  status.value = await get('/api/setup/status').catch(() => null)
  urls.public_url = location.origin
  if (status.value?.signed_in_admin || store.me?.role === 'admin') {
    await loadSystem()
    step.value = 1
  } else if (status.value?.has_admin) {
    router.replace({ name: 'login', query: { next: '/setup' } })
  }
})

async function loadSystem() {
  sys.value = await get('/api/admin/system')
  const s = sys.value.settings
  urls.org_name = s.org_name.value || 'QuickIMS'
  urls.public_url = s.public_url.value || location.origin
  urls.nextcloud_url = s.nextcloud_url.value
  if (s.sso_provider.value !== 'none') sso.provider = s.sso_provider.value
  sso.client_id = s.oidc_client_id.value || s.nc_client_id.value
  sso.scopes = s.oidc_scopes.value || sso.scopes
  sso.admin_groups = s.role_admin_groups.value || sso.admin_groups
  sso.editor_groups = s.role_editor_groups.value
  sso.default_role = s.default_role.value
}

async function createAdmin() {
  err.value = ''
  if (admin.password !== admin.password2) return (err.value = 'Passwords do not match')
  busy.value = true
  try {
    await post('/api/setup/admin', { token: admin.token, username: admin.username, password: admin.password, display_name: admin.display_name })
    await loadBootstrap()
    await loadSystem()
    step.value = 1
  } catch (e) {
    err.value = e.message
  } finally {
    busy.value = false
  }
}

const sameSite = computed(() => {
  try {
    const a = new URL(urls.public_url).hostname.split('.').slice(-2).join('.')
    const b = new URL(urls.nextcloud_url).hostname.split('.').slice(-2).join('.')
    return a === b
  } catch {
    return null
  }
})

async function saveUrls() {
  busy.value = true
  err.value = ''
  try {
    sys.value = await put('/api/admin/system', { changes: { org_name: urls.org_name, public_url: urls.public_url, nextcloud_url: urls.nextcloud_url } })
    if (urls.nextcloud_url && !sso.discovery) sso.discovery = sys.value.derived.nextcloud_oidc_discovery
    if (urls.nextcloud_url && !sso.issuer) sso.issuer = urls.nextcloud_url.replace(/\/+$/, '')
    step.value = 2
  } catch (e) {
    err.value = e.message
  } finally {
    busy.value = false
  }
}

function ssoChanges() {
  const base = {
    sso_provider: sso.provider, sso_button_label: sso.button, sso_auto_login: sso.auto_login,
    role_admin_groups: sso.admin_groups, role_editor_groups: sso.editor_groups, default_role: sso.default_role,
  }
  if (sso.provider === 'oidc') {
    Object.assign(base, { oidc_issuer: sso.issuer, oidc_discovery_url: sso.discovery, oidc_client_id: sso.client_id, oidc_scopes: sso.scopes })
    if (sso.client_secret) base.oidc_client_secret = sso.client_secret
  } else if (sso.provider === 'nextcloud') {
    Object.assign(base, { nc_client_id: sso.client_id })
    if (sso.client_secret) base.nc_client_secret = sso.client_secret
  }
  return base
}

async function saveSso(test = false) {
  busy.value = true
  err.value = ''
  testResult.value = null
  try {
    sys.value = await put('/api/admin/system', { changes: ssoChanges() })
    if (test && sso.provider !== 'none') testResult.value = await post('/api/admin/system/test-sso')
    else step.value = 3
  } catch (e) {
    err.value = e.message
  } finally {
    busy.value = false
  }
}

async function savePrinter(test = false) {
  busy.value = true
  err.value = ''
  try {
    const body = { name: printer.name, kind: 'zpl_tcp', host: printer.host, port: printer.port, dpi: printer.dpi, options: { media: printer.media }, is_default: true }
    const p = printerId.value ? await put(`/api/printers/${printerId.value}`, body) : await post('/api/printers', body)
    printerId.value = p.id
    if (test) {
      const c = await post(`/api/printers/${p.id}/check`)
      if (!c.ok) throw new Error(c.message)
      await post(`/api/printers/${p.id}/test`)
      toast('Test label sent', 'ok')
    } else step.value = 4
  } catch (e) {
    err.value = e.message
  } finally {
    busy.value = false
  }
}

async function finish() {
  busy.value = true
  try {
    await post('/api/setup/complete')
    await loadBootstrap()
    router.replace('/')
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
const redirectUri = computed(() => sys.value?.derived?.redirect_uri || `${urls.public_url}/auth/callback`)
</script>

<template>
  <div class="page narrow" style="padding: 1rem">
    <div class="row mb"><img src="/icon.svg" alt="" width="34" height="34" /><h1 class="mb0">QuickIMS setup</h1></div>
    <div class="steps"><span v-for="(s, i) in STEPS" :key="s" :class="{ done: i <= step }"></span></div>
    <p class="muted small">Step {{ step + 1 }} of {{ STEPS.length }}: {{ STEPS[step] }}. Everything here can be changed later in Administration → System.</p>

    <div v-if="err" class="notice error"><Icon name="alert-circle" size="sm" /><div>{{ err }}</div></div>

    <!-- 1. admin -->
    <form v-if="step === 0" class="card" @submit.prevent="createAdmin">
      <h2>Create the administrator</h2>
      <p class="small">This local account always works, even if single sign-on breaks. Find the <strong>setup token</strong> in the container log:</p>
      <pre class="mono small" style="background: var(--bg-sunken); padding: 0.5rem; border-radius: 6px; overflow-x: auto">docker compose logs quickims | grep -A1 "setup token"</pre>
      <div class="field"><label>Setup token</label><input v-model="admin.token" class="mono" required autocomplete="off" /></div>
      <div class="form-grid two">
        <div class="field"><label>Username</label><input v-model="admin.username" required autocapitalize="off" /></div>
        <div class="field"><label>Display name</label><input v-model="admin.display_name" /></div>
        <div class="field"><label>Password (min. 8)</label><input v-model="admin.password" type="password" required autocomplete="new-password" /></div>
        <div class="field"><label>Repeat password</label><input v-model="admin.password2" type="password" required autocomplete="new-password" /></div>
      </div>
      <button class="btn primary" :disabled="busy" type="submit">Create and continue</button>
    </form>

    <!-- 2. urls -->
    <form v-if="step === 1" class="card" @submit.prevent="saveUrls">
      <h2>Addresses</h2>
      <div class="field"><label>Organisation name</label><input v-model="urls.org_name" /></div>
      <div class="field">
        <label>QuickIMS address (as people open it)</label>
        <input v-model="urls.public_url" placeholder="https://inventory.example.com" required />
        <span class="help">The HTTPS address behind your reverse proxy (Nginx Proxy Manager). Phones need HTTPS for the camera.</span>
      </div>
      <div class="field">
        <label>Nextcloud address</label>
        <input v-model="urls.nextcloud_url" placeholder="https://cloud.example.com" />
        <span class="help">Allows QuickIMS to be shown inside Nextcloud (External sites) and fills in single sign-on.</span>
      </div>
      <div v-if="urls.nextcloud_url && sameSite === false" class="notice warn small">
        <Icon name="alert-outline" size="sm" />
        <div>QuickIMS and Nextcloud look like different sites. Embedding still works in most browsers (cookies are set as partitioned),
          but the most reliable setup is a sub-domain of the same domain, e.g. <code>inventory.example.com</code> next to <code>cloud.example.com</code>.</div>
      </div>
      <button class="btn primary" :disabled="busy" type="submit">Save and continue</button>
    </form>

    <!-- 3. sso -->
    <div v-if="step === 2" class="card">
      <h2>Sign-in with Nextcloud</h2>
      <div class="field">
        <label>Method</label>
        <select v-model="sso.provider">
          <option value="oidc">Nextcloud "OpenID Connect Provider" app (recommended)</option>
          <option value="nextcloud">Nextcloud built-in OAuth 2.0 (asks "Grant access" at each sign-in)</option>
          <option value="none">Only local accounts for now</option>
        </select>
      </div>
      <template v-if="sso.provider === 'oidc'">
        <ol class="small">
          <li>In Nextcloud install the app <strong>OpenID Connect Provider</strong>.</li>
          <li>Administration settings → Security → <strong>OpenID Connect clients</strong> → add a client named QuickIMS.</li>
          <li>Redirect URI: <code>{{ redirectUri }}</code> <button class="btn ghost small" type="button" @click="copyText(redirectUri)"><Icon name="content-copy" size="sm" /></button></li>
          <li>Type <em>confidential</em>, signing algorithm <em>RS256</em>. Copy the client ID and secret below.</li>
        </ol>
        <div class="form-grid two">
          <div class="field"><label>Client ID</label><input v-model="sso.client_id" class="mono" /></div>
          <div class="field"><label>Client secret</label><input v-model="sso.client_secret" type="password" class="mono" :placeholder="sys?.settings.oidc_client_secret.is_set ? '(saved - leave empty to keep)' : ''" /></div>
        </div>
        <div class="field"><label>Discovery URL</label><input v-model="sso.discovery" class="mono" /></div>
        <div class="field"><label>Scopes</label><input v-model="sso.scopes" class="mono" /><span class="help">"groups" lets QuickIMS read Nextcloud groups for roles.</span></div>
      </template>
      <template v-if="sso.provider === 'nextcloud'">
        <ol class="small">
          <li>Nextcloud → Administration settings → Security → <strong>OAuth 2.0 clients</strong> → add "QuickIMS".</li>
          <li>Redirection URI: <code>{{ redirectUri }}</code> <button class="btn ghost small" type="button" @click="copyText(redirectUri)"><Icon name="content-copy" size="sm" /></button></li>
        </ol>
        <div class="form-grid two">
          <div class="field"><label>Client identifier</label><input v-model="sso.client_id" class="mono" /></div>
          <div class="field"><label>Secret</label><input v-model="sso.client_secret" type="password" class="mono" /></div>
        </div>
      </template>
      <fieldset v-if="sso.provider !== 'none'">
        <legend>Roles from Nextcloud groups</legend>
        <div class="form-grid three">
          <div class="field"><label>Admin groups</label><input v-model="sso.admin_groups" placeholder="admin" /></div>
          <div class="field"><label>Editor groups</label><input v-model="sso.editor_groups" placeholder="inventory" /></div>
          <div class="field">
            <label>Everyone else</label>
            <select v-model="sso.default_role"><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="none">No access</option></select>
          </div>
        </div>
        <label class="check"><input v-model="sso.auto_login" type="checkbox" /> Sign in automatically (no login page inside Nextcloud)</label>
      </fieldset>
      <div v-if="testResult" class="notice small" :class="testResult.ok ? 'ok' : 'error'">
        <div v-if="testResult.ok">Reached {{ testResult.issuer || 'Nextcloud ' + (testResult.nextcloud_version || '') }}.
          <span v-if="testResult.groups_scope_supported === false"> The provider does not list the "groups" scope - roles will use the default.</span></div>
        <div v-else>{{ testResult.error }}</div>
      </div>
      <div class="btn-row">
        <button v-if="sso.provider !== 'none'" class="btn" :disabled="busy" type="button" @click="saveSso(true)">Save and test</button>
        <button class="btn primary" :disabled="busy" type="button" @click="saveSso(false)">Save and continue</button>
      </div>
    </div>

    <!-- 4. printer -->
    <div v-if="step === 3" class="card">
      <h2>Bixolon label printer (network)</h2>
      <p class="small">QuickIMS sends labels as ZPL (Bixolon "BPL-Z" emulation) to TCP port 9100. Printers on USB can print from the browser as PDF - skip this step.</p>
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="printer.name" /></div>
        <div class="field"><label>IP address / host</label><input v-model="printer.host" placeholder="192.168.1.50" class="mono" /></div>
        <div class="field"><label>Port</label><input v-model.number="printer.port" type="number" /></div>
        <div class="field"><label>Resolution</label><select v-model.number="printer.dpi"><option :value="203">203 dpi</option><option :value="300">300 dpi</option></select></div>
        <div class="field"><label>Media</label><select v-model="printer.media"><option value="gap">Labels with gaps</option><option value="mark">Black mark</option><option value="continuous">Continuous</option><option value="">Printer setting</option></select></div>
      </div>
      <div class="btn-row">
        <button class="btn" :disabled="busy || !printer.host" type="button" @click="savePrinter(true)"><Icon name="printer" size="sm" /> Save and print test label</button>
        <button class="btn primary" :disabled="busy || !printer.host" type="button" @click="savePrinter(false)">Save and continue</button>
        <button class="btn ghost" type="button" @click="step = 4">Skip</button>
      </div>
    </div>

    <!-- 5. finish -->
    <div v-if="step === 4" class="card">
      <h2>Done</h2>
      <p>Starter data is ready: statuses <strong>Received → Installed → RMA → Shipped</strong>, location types (Site, Room, Rack, Shelf, Box),
        a "Device" type with serial/MAC fields, workflows and 50×25 mm label templates. Change any of it in Administration.</p>
      <h3>Show QuickIMS inside Nextcloud</h3>
      <ol class="small">
        <li>Install the Nextcloud app <strong>External sites</strong>.</li>
        <li>Administration settings → External sites → add <code>{{ urls.public_url }}/?embedded=1</code>, name "Inventory".</li>
        <li>Phones: Nextcloud blocks the camera inside its frame, so open QuickIMS directly (add it to the home screen), or tick
          "Redirect" for the site so it opens outside the frame.</li>
      </ol>
      <button class="btn primary large" :disabled="busy" type="button" @click="finish">Start using QuickIMS</button>
    </div>

    <div v-if="step > 0 && step < 4" class="mt"><button class="btn ghost small" type="button" @click="step -= 1"><Icon name="arrow-left" size="sm" /> Back</button></div>
  </div>
</template>
