<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import { get, post, put } from '@/lib/api'
import { publicUrlProblems, sameSite } from '@/lib/site'
import { loadBootstrap } from '@/lib/store'
import { copyText, toast, toastError } from '@/lib/ui'

const data = ref(null)
const form = reactive({})
const secrets = reactive({ oidc_client_secret: '', nc_client_secret: '' })
const test = ref(null)
const busy = ref(false)

const S = (k) => data.value?.settings[k]
const pinned = (k) => S(k)?.source === 'env'

async function load() {
  data.value = await get('/api/admin/system')
  for (const [k, v] of Object.entries(data.value.settings)) if (!v.secret) form[k] = v.value
}
onMounted(load)

async function save() {
  busy.value = true
  try {
    const changes = {}
    for (const [k, v] of Object.entries(form)) if (!pinned(k) && v !== S(k).value) changes[k] = v
    for (const [k, v] of Object.entries(secrets)) if (v) changes[k] = v
    const res = await put('/api/admin/system', { changes })
    data.value = res
    for (const [k, v] of Object.entries(res.settings)) if (!v.secret) form[k] = v.value
    secrets.oidc_client_secret = secrets.nc_client_secret = ''
    toast(res.ignored?.length ? `Saved (not changed: ${res.ignored.join(', ')})` : 'Saved', res.ignored?.length ? 'warn' : 'ok')
    loadBootstrap()
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
async function runTest() {
  test.value = null
  try {
    test.value = await post('/api/admin/system/test-sso')
  } catch (e) {
    test.value = { ok: false, error: e.message }
  }
}
const embedUrl = computed(() => `${form.public_url || location.origin}/?embedded=1`)
// what the browser has open; the server's idea of it (derived.detected_url) says http behind a proxy it does not
// trust and loses the port behind older Nginx Proxy Manager versions
const browserOrigin = location.origin

// http://, an IP address or localhost, or not the address this browser has open (HS-3)
const urlProblems = computed(() => (form.public_url ? publicUrlProblems(form.public_url) : []))
// QuickIMS and Nextcloud on different sites (Public Suffix List and scheme): cookies inside the frame
// are third-party (HE-11)
const sitesDiffer = ref(false)
let siteCheck = 0
watch(() => [form.public_url, form.nextcloud_url], async ([a, b]) => {
  const n = ++siteCheck
  const same = a && b ? await sameSite(a, b).catch(() => null) : null
  if (n === siteCheck) sitesDiffer.value = same === false
})
// Roles or the sign-in permission depend on groups, but the scopes do not ask for them (HE-3)
const groupsScopeMissing = computed(() => form.sso_provider === 'oidc'
  && (['role_admin_groups', 'role_editor_groups', 'role_viewer_groups', 'allowed_groups'].some((k) => String(form[k] || '').trim())
    || form.default_role === 'none')
  && !String(form.oidc_scopes || '').split(/\s+/).includes('groups'))
const GROUPS_SCOPE_WARNING = 'Roles and "Only these groups may sign in" use groups from the identity provider, but Scopes has no "groups": '
  + 'the Nextcloud OIDC app then sends no groups, so everyone gets the role under "Everyone else". Add "groups" to Scopes.'
// The server's own warnings: a reverse proxy whose X-Forwarded-* headers QuickIMS ignores, FORWARDED_ALLOW_IPS=*, ...
const serverWarnings = computed(() => data.value?.derived.warnings || [])
const proxy = computed(() => data.value?.derived.proxy || null)
const PROXY_SOURCE = {
  detected: 'worked out at start: 127.0.0.1 and the networks of the container',
  fallback: "Docker's default networks: the container's own networks could not be read",
  env: 'FORWARDED_ALLOW_IPS',
  'uvicorn default': "uvicorn's default",
}
</script>

<template>
  <form v-if="data" @submit.prevent="save">
    <p class="small muted">Values marked <span class="chip tiny">env</span> are set by environment variables in docker compose and cannot be changed here.</p>
    <div v-for="w in serverWarnings" :key="w.code + (w.address || '')" class="notice warn small" :data-testid="`system-warning-${w.code}`">
      <Icon name="alert-outline" size="sm" /><div>{{ w.message }}</div>
    </div>

    <div class="card">
      <h2>Addresses &amp; embedding in Nextcloud</h2>
      <div class="form-grid two">
        <div class="field"><label>Organization name <span v-if="pinned('org_name')" class="chip tiny">env</span></label><input v-model="form.org_name" :disabled="pinned('org_name')" /></div>
        <div class="field">
          <label>QuickIMS address <span v-if="pinned('public_url')" class="chip tiny">env</span></label>
          <input v-model="form.public_url" :disabled="pinned('public_url')" placeholder="https://inventory.example.com" data-testid="system-public-url" />
          <span class="help">This browser opened: {{ browserOrigin }}</span>
        </div>
        <div class="field"><label>Nextcloud address <span v-if="pinned('nextcloud_url')" class="chip tiny">env</span></label><input v-model="form.nextcloud_url" :disabled="pinned('nextcloud_url')" placeholder="https://cloud.example.com" /></div>
        <div class="field"><label>Other sites allowed to embed QuickIMS</label><input v-model="form.embed_origins" :disabled="pinned('embed_origins')" placeholder="https://other.example.com" /></div>
      </div>
      <div v-for="p in urlProblems" :key="p.code" class="notice warn small" :data-testid="`system-url-${p.code}`"><Icon name="alert-outline" size="sm" /><div>{{ p.text }}</div></div>
      <div v-if="sitesDiffer" class="notice info small" data-testid="system-different-sites">
        <Icon name="information-outline" size="sm" />
        <div>QuickIMS and Nextcloud are different sites, so inside Nextcloud QuickIMS's cookies are third-party cookies: keep Cookie SameSite and
          Partitioned cookie on Auto. Single sign-on there runs in a small pop-up window, and the session inside Nextcloud is separate from
          the one in QuickIMS's own tab. Browsers that block the cookies there need QuickIMS opened in its own tab. A sub-domain of the
          Nextcloud domain avoids all of this.</div>
      </div>
      <p class="small">Allowed to embed now: <code>{{ data.derived.frame_ancestors.join(' ') }}</code></p>
      <p class="small">Nextcloud → External sites → URL: <code>{{ embedUrl }}</code> <button class="btn ghost small" type="button" @click="copyText(embedUrl)"><Icon name="content-copy" size="sm" /></button></p>
      <div class="form-grid three">
        <div class="field">
          <label>Cookie SameSite</label>
          <select v-model="form.cookie_samesite" :disabled="pinned('cookie_samesite')"><option value="auto">Auto</option><option value="lax">Lax (same site only)</option><option value="none">None (cross-site embedding)</option></select>
        </div>
        <div class="field">
          <label>Partitioned cookie (CHIPS)</label>
          <select v-model="form.cookie_partitioned" :disabled="pinned('cookie_partitioned')"><option value="auto">Auto</option><option value="true">On</option><option value="false">Off</option></select>
        </div>
        <div class="field"><label>Stay signed in (days)</label><input v-model.number="form.session_days" type="number" min="1" max="365" /></div>
      </div>
      <p class="small muted">In effect: SameSite={{ data.derived.cookie.samesite }}, Secure={{ data.derived.cookie.secure }}, Partitioned={{ data.derived.cookie.partitioned }}. Auto keeps sign-in working inside Nextcloud even on another domain (HTTPS required).</p>
      <p v-if="proxy" class="small muted" data-testid="system-proxy-trust">Reverse proxy headers (X-Forwarded-For, X-Forwarded-Proto) are trusted from
        <code>{{ proxy.forwarded_allow_ips || 'no address' }}</code> ({{ PROXY_SOURCE[proxy.source] || proxy.source }}).</p>
    </div>

    <div class="card">
      <h2>Single sign-on</h2>
      <div class="field">
        <label>Provider <span v-if="pinned('sso_provider')" class="chip tiny">env</span></label>
        <select v-model="form.sso_provider" :disabled="pinned('sso_provider')">
          <option value="none">None (local accounts)</option>
          <option value="oidc">OpenID Connect (Nextcloud OIDC app, Authentik, Keycloak…)</option>
          <option value="nextcloud">Nextcloud built-in OAuth 2.0</option>
        </select>
      </div>
      <p class="small">Redirect URI to register: <code>{{ data.derived.redirect_uri }}</code> <button class="btn ghost small" type="button" @click="copyText(data.derived.redirect_uri)"><Icon name="content-copy" size="sm" /></button></p>
      <template v-if="form.sso_provider === 'oidc'">
        <div class="form-grid two">
          <div class="field"><label>Issuer</label><input v-model="form.oidc_issuer" :disabled="pinned('oidc_issuer')" class="mono" /></div>
          <div class="field"><label>Discovery URL (optional)</label><input v-model="form.oidc_discovery_url" :disabled="pinned('oidc_discovery_url')" class="mono" :placeholder="data.derived.nextcloud_oidc_discovery" /></div>
          <div class="field"><label>Client ID</label><input v-model="form.oidc_client_id" :disabled="pinned('oidc_client_id')" class="mono" /></div>
          <div class="field"><label>Client secret</label><input v-model="secrets.oidc_client_secret" type="password" class="mono" :placeholder="S('oidc_client_secret').is_set ? '•••••• (saved)' : ''" :disabled="pinned('oidc_client_secret')" /></div>
          <div class="field"><label>Scopes</label><input v-model="form.oidc_scopes" class="mono" data-testid="system-scopes" /></div>
          <div class="field"><label>Groups claim</label><input v-model="form.oidc_groups_claim" class="mono" /></div>
          <div class="field"><label>Username claim</label><input v-model="form.oidc_username_claim" class="mono" /></div>
        </div>
      </template>
      <template v-if="form.sso_provider === 'nextcloud'">
        <div class="form-grid two">
          <div class="field"><label>Client identifier</label><input v-model="form.nc_client_id" :disabled="pinned('nc_client_id')" class="mono" /></div>
          <div class="field"><label>Secret</label><input v-model="secrets.nc_client_secret" type="password" class="mono" :placeholder="S('nc_client_secret').is_set ? '•••••• (saved)' : ''" /></div>
        </div>
      </template>
      <div class="form-grid two">
        <div class="field"><label>Button text</label><input v-model="form.sso_button_label" /></div>
        <div class="field" style="justify-content: flex-end">
          <label class="check"><input v-model="form.sso_auto_login" type="checkbox" /> Sign in automatically</label>
          <label class="check"><input v-model="form.local_login" type="checkbox" :disabled="pinned('local_login')" /> Allow local accounts</label>
        </div>
      </div>
      <div v-if="groupsScopeMissing" class="notice warn small" data-testid="system-groups-scope"><Icon name="alert-outline" size="sm" /><div>{{ GROUPS_SCOPE_WARNING }}</div></div>
      <div class="btn-row">
        <button class="btn small" type="button" @click="runTest">Test connection (save first)</button>
      </div>
      <div v-if="test" class="notice small mt" :class="test.ok ? (test.groups_mapping && test.groups_scope_requested === false ? 'warn' : 'ok') : 'error'" data-testid="system-sso-test">
        <div v-if="test.ok">OK - {{ test.issuer || 'Nextcloud ' + (test.nextcloud_version || '') }}<template v-if="test.scopes_supported">; scopes: {{ test.scopes_supported.join(', ') }}</template>
          <template v-if="test.scopes_requested">. Sign-in asks for: {{ test.scopes_requested }}</template><template v-if="test.groups_mapping && test.groups_scope_requested === false">. {{ GROUPS_SCOPE_WARNING }}</template></div>
        <div v-else>{{ test.error }}</div>
      </div>
    </div>

    <div class="card">
      <h2>Roles</h2>
      <p class="small muted">Groups come from the identity provider (Nextcloud group IDs). Comma separated. Admins can also set a role per user, which then sticks.</p>
      <div class="form-grid two">
        <div class="field"><label>Admin groups</label><input v-model="form.role_admin_groups" :disabled="pinned('role_admin_groups')" /></div>
        <div class="field"><label>Editor groups</label><input v-model="form.role_editor_groups" :disabled="pinned('role_editor_groups')" /></div>
        <div class="field"><label>Viewer groups</label><input v-model="form.role_viewer_groups" :disabled="pinned('role_viewer_groups')" /></div>
        <div class="field"><label>Only these groups may sign in</label><input v-model="form.allowed_groups" :disabled="pinned('allowed_groups')" placeholder="(everyone)" /></div>
        <div class="field">
          <label>Everyone else</label>
          <select v-model="form.default_role" :disabled="pinned('default_role')"><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="admin">Admin</option><option value="none">No access</option></select>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Carrier tracking links</h2>
      <p class="small muted"><code v-pre>{n}</code> is replaced with the tracking number.</p>
      <div class="field" v-for="c in ['ups', 'usps', 'fedex', 'dhl']" :key="c"><label>{{ c.toUpperCase() }}</label><input v-model="form[`tracking_url_${c}`]" class="mono" /></div>
    </div>

    <div class="card">
      <h2>Other</h2>
      <div class="form-grid two">
        <div class="field"><label>Max upload size (MB)</label><input v-model.number="form.max_upload_mb" type="number" min="1" max="500" /></div>
      </div>
    </div>
    <button class="btn primary large" type="submit" :disabled="busy"><Icon name="check" /> Save</button>
  </form>
  <div v-else class="skeleton" style="height: 10rem"></div>
</template>
