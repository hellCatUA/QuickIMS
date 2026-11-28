<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { get, post, put } from '@/lib/api'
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
</script>

<template>
  <form v-if="data" @submit.prevent="save">
    <p class="small muted">Values marked <span class="chip tiny">env</span> are set by environment variables in docker compose and cannot be changed here.</p>

    <div class="card">
      <h2>Addresses &amp; embedding in Nextcloud</h2>
      <div class="form-grid two">
        <div class="field"><label>Organization name <span v-if="pinned('org_name')" class="chip tiny">env</span></label><input v-model="form.org_name" :disabled="pinned('org_name')" /></div>
        <div class="field">
          <label>QuickIMS address <span v-if="pinned('public_url')" class="chip tiny">env</span></label>
          <input v-model="form.public_url" :disabled="pinned('public_url')" placeholder="https://inventory.example.com" />
          <span class="help">This browser opened: {{ data.derived.detected_url }}</span>
        </div>
        <div class="field"><label>Nextcloud address <span v-if="pinned('nextcloud_url')" class="chip tiny">env</span></label><input v-model="form.nextcloud_url" :disabled="pinned('nextcloud_url')" placeholder="https://cloud.example.com" /></div>
        <div class="field"><label>Other sites allowed to embed QuickIMS</label><input v-model="form.embed_origins" :disabled="pinned('embed_origins')" placeholder="https://other.example.com" /></div>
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
          <div class="field"><label>Scopes</label><input v-model="form.oidc_scopes" class="mono" /></div>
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
      <div class="btn-row">
        <button class="btn small" type="button" @click="runTest">Test connection (save first)</button>
      </div>
      <div v-if="test" class="notice small mt" :class="test.ok ? 'ok' : 'error'">
        <div v-if="test.ok">OK - {{ test.issuer || 'Nextcloud ' + (test.nextcloud_version || '') }}<template v-if="test.scopes_supported">; scopes: {{ test.scopes_supported.join(', ') }}</template></div>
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
