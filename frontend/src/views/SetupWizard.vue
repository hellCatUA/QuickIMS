<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import SrpSetupHelp from '@/components/printer/SrpSetupHelp.vue'
import { del, get, post, put } from '@/lib/api'
import { checkPrinter, errorText, printerAction, printerPlace } from '@/lib/printing'
import { openedAtNote, publicUrlProblems, sameSite, suggestedPublicUrl } from '@/lib/site'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, copyText, toast, toastError } from '@/lib/ui'
import { DEFAULT_SDK_URL, normalizeSdkUrl, sdkUrlError } from '@/lib/webprint'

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
// model "srp": BIXOLON SRP-S300 with a 40 mm roll (ESC/POS: network, USB on the server or USB on this computer);
// model "zpl": a ZPL label printer on the network.
const printer = reactive({
  model: 'srp', kind: 'escpos_tcp', name: 'BIXOLON SRP-S300', host: '', port: 9100, dpi: 203, media: 'gap',
  device: '/dev/usb/lp0', sdk_url: DEFAULT_SDK_URL, sdk_printer: '', rollTemplates: true,
})
const testResult = ref(null)
const printerId = ref(null)
const savedPrinter = ref(null) // the printer this step saved (the default printer), for the Done step
const printFailed = ref(false) // its last "Save and print ..." did not reach it
const printerErr = ref(null) // the error notice next to the printer step's buttons
const printedNote = ref(false)
const srp = computed(() => printer.model === 'srp')
const printerReady = computed(() => {
  if (!srp.value || printer.kind === 'escpos_tcp') return !!printer.host.trim()
  if (printer.kind === 'escpos_usb') return !!printer.device.trim()
  return !!printer.sdk_printer.trim()
})
function modelChanged() {
  const names = { srp: 'BIXOLON SRP-S300', zpl: 'Bixolon' }
  if (Object.values(names).includes(printer.name)) printer.name = names[printer.model]
  printedNote.value = false
}

const STEPS = ['Administrator', 'Addresses', 'Sign-in', 'Label printer', 'Finish']
// where each step's settings can be changed later
const WHERE = ['Administration → Users', 'Administration → System', 'Administration → System',
  'Administration → Printers and Label templates', 'Administration']

onMounted(async () => {
  status.value = await get('/api/setup/status').catch(() => null)
  // the browser's address only when it is an https:// name, not http://<server-ip>:8000 (HS-3)
  urls.public_url = suggestedPublicUrl()
  if (status.value?.signed_in_admin || store.me?.role === 'admin') {
    // /setup is a public route, so after a reload nothing has loaded the session yet: without its CSRF token
    // every save below would be refused (403)
    if (!store.me) await loadBootstrap().catch(() => {})
    await loadSystem()
    step.value = 1
  } else if (status.value?.has_admin) {
    router.replace({ name: 'login', query: { next: '/setup', manual: '1' } })
  }
})

// Settings saved before (or pinned in docker compose) are shown as they are; the others keep this
// wizard's defaults, which are meant for Nextcloud (Scopes with "groups", Admin groups "admin", ...).
const SSO_FIELDS = {
  scopes: 'oidc_scopes', admin_groups: 'role_admin_groups', editor_groups: 'role_editor_groups', default_role: 'default_role',
  auto_login: 'sso_auto_login', button: 'sso_button_label', discovery: 'oidc_discovery_url', issuer: 'oidc_issuer',
}
async function loadSystem() {
  sys.value = await get('/api/admin/system')
  const s = sys.value.settings
  urls.org_name = s.org_name.value || 'QuickIMS'
  urls.public_url = s.public_url.value || suggestedPublicUrl()
  urls.nextcloud_url = s.nextcloud_url.value
  if (s.sso_provider.value !== 'none') sso.provider = s.sso_provider.value
  sso.client_id = s.oidc_client_id.value || s.nc_client_id.value
  for (const [field, key] of Object.entries(SSO_FIELDS)) if (s[key] && s[key].source !== 'default') sso[field] = s[key].value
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
    if (!(await notADeadEnd(e))) err.value = e.message
  } finally {
    busy.value = false
  }
}

// "An administrator already exists" (409: a first attempt that failed after the account was made, another
// device) or a refused save because another tab of this browser signed in meanwhile (403): continue the
// setup as that administrator, or sign in first and come back here. Returns false for other errors.
async function notADeadEnd(e) {
  if (e.status !== 409 && e.status !== 403) return false
  const st = await get('/api/setup/status').catch(() => null)
  if (!st?.has_admin) return false
  status.value = st
  if (st.signed_in_admin) {
    await loadBootstrap().catch(() => {})
    await loadSystem()
    step.value = 1
  } else {
    toast('An administrator already exists - sign in to continue the setup', 'warn')
    router.replace({ name: 'login', query: { next: '/setup', manual: '1' } })
  }
  return true
}

// Addresses: the QuickIMS address must be the https:// name people use (HS-3); QuickIMS and Nextcloud on
// different sites (Public Suffix List, scheme) need partitioned cookies inside the frame (HE-11).
const openedAt = openedAtNote()
const urlProblems = computed(() => publicUrlProblems(urls.public_url))
const sitesDiffer = ref(false)
let siteCheck = 0
watch(() => [urls.public_url, urls.nextcloud_url], async ([a, b]) => {
  const n = ++siteCheck
  const same = a && b ? await sameSite(a, b).catch(() => null) : null
  if (n === siteCheck) sitesDiffer.value = same === false
}, { immediate: true })

// The Nextcloud OIDC app sends group IDs only for the "groups" scope: without it, roles from groups do nothing.
const groupsScopeMissing = computed(() => sso.provider === 'oidc'
  && (!!sso.admin_groups.trim() || !!sso.editor_groups.trim() || sso.default_role === 'none')
  && !sso.scopes.split(/\s+/).includes('groups'))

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

function printerBody() {
  if (!srp.value) {
    return { name: printer.name, kind: 'zpl_tcp', host: printer.host, port: printer.port, dpi: printer.dpi, options: { media: printer.media }, is_default: true }
  }
  const options = { paper_mm: 40 } // the server fills in the other ESC/POS defaults (printable width 32 mm)
  if (printer.kind === 'escpos_usb') options.device = printer.device.trim()
  if (printer.kind === 'escpos_sdk') {
    const url = normalizeSdkUrl(printer.sdk_url)
    if (!url) throw new Error(sdkUrlError(printer.sdk_url))
    Object.assign(options, { sdk_url: url, sdk_printer: printer.sdk_printer.trim() })
  }
  const host = printer.kind === 'escpos_tcp' ? printer.host : ''
  return { name: printer.name, kind: printer.kind, host, port: printer.port, dpi: 203, options, is_default: true }
}

async function savePrinter(test = false) {
  busy.value = true
  err.value = ''
  printedNote.value = false
  try {
    const body = printerBody()
    const p = printerId.value ? await put(`/api/printers/${printerId.value}`, body) : await post('/api/printers', body)
    printerId.value = p.id
    savedPrinter.value = p
    if (srp.value && printer.rollTemplates) await post('/api/label-templates/presets', { preset: 'roll40', make_default: true })
    if (test) {
      printFailed.value = true // until the print went out
      const c = await checkPrinter(p)
      if (!c.ok) throw new Error(c.message)
      const r = await printerAction(p, srp.value ? 'calibrate' : 'test')
      printFailed.value = false
      toast(r.message, 'ok')
      printedNote.value = srp.value
    } else step.value = 4
  } catch (e) {
    err.value = errorText(e)
    // next to the buttons that were pressed, also on a phone scrolled down to them
    await nextTick()
    printerErr.value?.scrollIntoView?.({ block: 'nearest' })
  } finally {
    busy.value = false
  }
}

// Skip after a failed alignment / test print: that printer is already saved as the default, so later prints
// would go to it and fail instead of opening a PDF. Ask whether to keep it.
async function skipPrinter() {
  err.value = ''
  if (printerId.value && printFailed.value) {
    const p = savedPrinter.value
    const templates = srp.value && printer.rollTemplates
      ? '\n\nThe 40 mm roll templates stay the default templates (Administration → Label templates).' : ''
    const remove = await confirmDialog('Keep the printer that did not answer?',
      `${p.name} (${printerPlace(p)}) was saved as the default printer, but it did not answer. Keep it and fix it later under `
      + `Administration → Printers, or remove it: labels then open as a PDF in the browser.${templates}`,
      { confirmText: 'Remove printer', cancelText: 'Keep printer', danger: true })
    if (remove) {
      try {
        await del(`/api/printers/${printerId.value}`)
        printerId.value = null
        savedPrinter.value = null
        printFailed.value = false
      } catch (e) {
        return toastError(e)
      }
    }
  }
  step.value = 4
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
const testWarns = computed(() => testResult.value?.groups_scope_supported === false
  || (testResult.value?.groups_mapping && testResult.value?.groups_scope_requested === false))
const GROUPS_SCOPE_WARNING = 'Roles from Nextcloud groups need "groups" in Scopes: without it Nextcloud sends no groups, and everyone, '
  + 'Nextcloud admins included, gets the role under "Everyone else". Add "groups" to Scopes.'
</script>

<template>
  <div class="page narrow" style="padding: 1rem">
    <div class="row mb"><img src="/icon.svg" alt="" width="34" height="34" /><h1 class="mb0">QuickIMS setup</h1></div>
    <div class="steps"><span v-for="(s, i) in STEPS" :key="s" :class="{ done: i <= step }"></span></div>
    <p class="muted small" data-testid="setup-step-note">Step {{ step + 1 }} of {{ STEPS.length }}: {{ STEPS[step] }}. Everything here can be changed later in {{ WHERE[step] }}.</p>

    <div v-if="err && step !== 3" class="notice error"><Icon name="alert-circle" size="sm" /><div>{{ err }}</div></div>

    <!-- 1. admin -->
    <form v-if="step === 0" class="card" @submit.prevent="createAdmin">
      <h2>Create the administrator</h2>
      <p class="small">This local account always works, even if single sign-on breaks: the sign-in page always offers it (“Sign in with a local account”, or open <code>/login?manual=1</code>). Find the <strong>setup token</strong> in the container log:</p>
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
      <div class="field"><label>Organization name</label><input v-model="urls.org_name" /></div>
      <div class="field">
        <label>QuickIMS address (as people open it)</label>
        <input v-model="urls.public_url" placeholder="https://inventory.example.com" required data-testid="setup-public-url" />
        <span class="help">The HTTPS address behind your reverse proxy (Nginx Proxy Manager). Phones need HTTPS for the camera.</span>
      </div>
      <div v-if="openedAt && !urls.public_url" class="notice warn small" data-testid="setup-opened-at"><Icon name="alert-outline" size="sm" /><div>{{ openedAt }}</div></div>
      <div v-for="p in urlProblems" :key="p.code" class="notice warn small" :data-testid="`setup-url-${p.code}`"><Icon name="alert-outline" size="sm" /><div>{{ p.text }}</div></div>
      <div class="field">
        <label>Nextcloud address</label>
        <input v-model="urls.nextcloud_url" placeholder="https://cloud.example.com" />
        <span class="help">Allows QuickIMS to be shown inside Nextcloud (External sites) and fills in single sign-on.</span>
      </div>
      <div v-if="urls.nextcloud_url && sitesDiffer" class="notice warn small" data-testid="setup-different-sites">
        <Icon name="alert-outline" size="sm" />
        <div>QuickIMS and Nextcloud are different sites. Inside Nextcloud, QuickIMS then signs in through a small pop-up window (one click,
          no Nextcloud login page), its session there is separate from the one in its own tab, and browsers that block its cookies inside
          the frame need QuickIMS in its own tab. A sub-domain of the Nextcloud domain avoids all of this, e.g. <code>inventory.example.com</code>
          next to <code>cloud.example.com</code>.</div>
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
          <li>Redirect URI: <code data-testid="setup-redirect-uri">{{ redirectUri }}</code> <button class="btn ghost small" type="button" @click="copyText(redirectUri)"><Icon name="content-copy" size="sm" /></button></li>
          <li>Type <em>confidential</em>, signing algorithm <em>RS256</em>. Copy the client ID and secret below.</li>
        </ol>
        <div class="form-grid two">
          <div class="field"><label>Client ID</label><input v-model="sso.client_id" class="mono" /></div>
          <div class="field"><label>Client secret</label><input v-model="sso.client_secret" type="password" class="mono" :placeholder="sys?.settings.oidc_client_secret.is_set ? '(saved - leave empty to keep)' : ''" /></div>
        </div>
        <div class="field"><label>Discovery URL</label><input v-model="sso.discovery" class="mono" /></div>
        <div class="field"><label>Scopes</label><input v-model="sso.scopes" class="mono" /><span class="help">"groups" lets QuickIMS read Nextcloud groups for roles.</span></div>
        <div v-if="groupsScopeMissing" class="notice warn small" data-testid="setup-groups-scope"><Icon name="alert-outline" size="sm" /><div>{{ GROUPS_SCOPE_WARNING }}</div></div>
      </template>
      <div v-if="sso.provider !== 'none' && urlProblems.length" class="notice warn small" data-testid="setup-sso-url-warning">
        <Icon name="alert-outline" size="sm" /><div>The redirect URI is made from the QuickIMS address of the previous step: {{ urlProblems[0].text }}</div>
      </div>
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
        <div class="field mb0">
          <label class="check"><input v-model="sso.auto_login" type="checkbox" /> Sign in automatically</label>
          <span class="help">Opening QuickIMS signs in with the Nextcloud session, without a sign-in page. Inside Nextcloud on another site,
            signing in takes one click instead (a pop-up window: browsers open those only on a click).</span>
        </div>
      </fieldset>
      <div v-if="testResult" class="notice small" :class="testResult.ok ? (testWarns ? 'warn' : 'ok') : 'error'" data-testid="setup-sso-test">
        <div v-if="testResult.ok">Reached {{ testResult.issuer || 'Nextcloud ' + (testResult.nextcloud_version || '') }}.
          <span v-if="testResult.groups_scope_supported === false"> The provider does not list the "groups" scope - roles will use the default.</span>
          <span v-else-if="testResult.groups_mapping && testResult.groups_scope_requested === false"> {{ GROUPS_SCOPE_WARNING }}</span></div>
        <div v-else>{{ testResult.error }}</div>
      </div>
      <div class="btn-row">
        <button v-if="sso.provider !== 'none'" class="btn" :disabled="busy" type="button" @click="saveSso(true)">Save and test</button>
        <button class="btn primary" :disabled="busy" type="button" @click="saveSso(false)">Save and continue</button>
      </div>
    </div>

    <!-- 4. printer -->
    <div v-if="step === 3" class="card" data-testid="setup-printer">
      <h2>Bixolon label printer</h2>
      <p class="small">Choose the printer for QuickIMS labels. No label printer yet? Skip this step: labels then open as a PDF in the browser, and a printer can be added later under Administration → Printers.</p>
      <div class="field">
        <label for="sw-model">Printer</label>
        <select id="sw-model" v-model="printer.model" data-testid="setup-printer-model" @change="modelChanged">
          <option value="srp">BIXOLON SRP-S300 (40 mm roll)</option>
          <option value="zpl">Label printer with ZPL (BIXOLON BPL-Z, Zebra) - network</option>
        </select>
        <span v-if="srp" class="help">A receipt/linerless printer: QuickIMS sends each label as an image (ESC/POS), 32 mm wide on the 40 mm roll, and cuts after each label.</span>
        <span v-else class="help">QuickIMS sends labels as ZPL to TCP port 9100.</span>
      </div>
      <template v-if="srp">
        <div class="field">
          <label for="sw-kind">Connection</label>
          <select id="sw-kind" v-model="printer.kind" data-testid="setup-printer-kind" @change="printedNote = false">
            <option value="escpos_tcp">Network (Ethernet or Wi-Fi card, port 9100)</option>
            <option value="escpos_usb">USB cable to the QuickIMS server</option>
            <option value="escpos_sdk">USB cable to this computer (BIXOLON Web Print SDK)</option>
          </select>
          <span class="help" data-testid="setup-printer-kind-help">Not sure? Look at the back of the printer. Network: an interface card with a network socket (RJ45) and a Function key (IFJ-E), or with a USB / Ethernet switch set to Ethernet (IFJ-EL); a card with no socket may be the Wi-Fi card. The small 6-pin DK socket next to USB is the cash drawer port, not a network socket. Details under "SRP-S300 setup" below.</span>
        </div>
        <div class="form-grid two">
          <div class="field"><label for="sw-name">Name</label><input id="sw-name" v-model="printer.name" /></div>
          <template v-if="printer.kind === 'escpos_tcp'">
            <div class="field"><label for="sw-host">IP address / host</label><input id="sw-host" v-model="printer.host" placeholder="192.168.1.50" class="mono" data-testid="setup-printer-host" /></div>
            <div class="field"><label for="sw-port">Port</label><input id="sw-port" v-model.number="printer.port" type="number" /></div>
          </template>
          <div v-if="printer.kind === 'escpos_usb'" class="field">
            <label for="sw-device">Device on the QuickIMS server</label><input id="sw-device" v-model="printer.device" class="mono" placeholder="/dev/usb/lp0" />
            <span class="help">Set <code>USB_PRINTER</code> and <code>device_cgroup_rules</code> in docker-compose.yml (see docs/printing.md): QuickIMS then starts even while the printer is off. With <code>devices:</code> instead, Docker does not start QuickIMS while the printer is off or unplugged.</span>
          </div>
          <template v-if="printer.kind === 'escpos_sdk'">
            <div class="field"><label for="sw-sdk-url">Web Print SDK address</label><input id="sw-sdk-url" v-model="printer.sdk_url" class="mono" :placeholder="DEFAULT_SDK_URL" /></div>
            <div class="field"><label for="sw-sdk-name">Logical name (as set in BIXOLON Web Print SDK)</label><input id="sw-sdk-name" v-model="printer.sdk_printer" placeholder="Printer1" autocapitalize="off" /></div>
          </template>
        </div>
        <p v-if="printer.kind === 'escpos_sdk'" class="small muted">Install BIXOLON Web Print SDK on this computer and add the printer there. Print a test label under Administration → Printers after setup: the page has to be reloaded once before it can reach the SDK.</p>
        <label class="check mb"><input v-model="printer.rollTemplates" type="checkbox" data-testid="setup-roll-templates" /> Use the 40 mm roll templates as defaults</label>
      </template>
      <div v-else class="form-grid two">
        <div class="field"><label>Name</label><input v-model="printer.name" /></div>
        <div class="field"><label>IP address / host</label><input v-model="printer.host" placeholder="192.168.1.50" class="mono" /></div>
        <div class="field"><label>Port</label><input v-model.number="printer.port" type="number" /></div>
        <div class="field"><label>Resolution</label><select v-model.number="printer.dpi"><option :value="203">203 dpi</option><option :value="300">300 dpi</option></select></div>
        <div class="field"><label>Media</label><select v-model="printer.media"><option value="gap">Labels with gaps</option><option value="mark">Black mark</option><option value="continuous">Continuous</option><option value="">Printer setting</option></select></div>
      </div>
      <div v-if="printedNote" class="notice ok small"><Icon name="check-circle-outline" size="sm" /><div>Alignment frame printed. The paper's position across the print head differs from printer to printer: after setup, open Administration → Printers → Calibrate, measure the blank paper left and right of the frame and QuickIMS centers the labels.</div></div>
      <div v-if="err" ref="printerErr" class="notice error small" data-testid="setup-printer-error"><Icon name="alert-circle" size="sm" /><div>{{ err }}</div></div>
      <div class="btn-row">
        <button v-if="!srp || printer.kind !== 'escpos_sdk'" class="btn" :disabled="busy || !printerReady" type="button" data-testid="setup-printer-test" @click="savePrinter(true)">
          <Icon :name="busy ? 'sync' : 'printer'" size="sm" :class="{ spin: busy }" /> {{ busy ? 'Printing…' : srp ? 'Save and print alignment frame' : 'Save and print test label' }}
        </button>
        <button class="btn primary" :disabled="busy || !printerReady" type="button" data-testid="setup-printer-save" @click="savePrinter(false)">Save and continue</button>
        <button class="btn ghost" type="button" :disabled="busy" data-testid="setup-printer-skip" @click="skipPrinter">Skip</button>
      </div>
      <p v-if="busy && srp && printer.kind === 'escpos_tcp'" class="small muted mb0">If the printer does not answer, this takes up to about 20 seconds.</p>
      <SrpSetupHelp v-if="srp" class="mt" />
    </div>

    <!-- 5. finish -->
    <div v-if="step === 4" class="card">
      <h2>Done</h2>
      <p>Starter data is ready: statuses <strong>Received → Installed → RMA → Shipped</strong>, location types (Site, Room, Rack, Shelf, Box),
        a "Device" type with serial/MAC fields, workflows and label templates (50×25 mm, and 32 mm wide for a 40 mm roll). Change any of it in Administration.</p>
      <p data-testid="setup-done-printer">
        <template v-if="savedPrinter">Default printer: <strong>{{ savedPrinter.name }}</strong> ({{ printerPlace(savedPrinter) }}).<template v-if="printFailed"> It did not answer during setup: check it under Administration → Printers.</template></template>
        <template v-else>No label printer: labels open as a PDF in the browser. Add a printer under Administration → Printers.</template>
      </p>
      <h3>Show QuickIMS inside Nextcloud</h3>
      <ol class="small">
        <li>Install the Nextcloud app <strong>External sites</strong>.</li>
        <li>Administration settings → External sites → add <code>{{ urls.public_url }}/?embedded=1</code>, name "Inventory".</li>
        <li>Phones: Nextcloud blocks the camera inside its frame, so open QuickIMS directly (add it to the home screen), or tick
          "Redirect" for the site so it opens outside the frame.</li>
      </ol>
      <button class="btn primary large" :disabled="busy" type="button" @click="finish">Start using QuickIMS</button>
    </div>

    <div v-if="step > 0" class="mt"><button class="btn ghost small" type="button" data-testid="setup-back" :disabled="busy" @click="step -= 1"><Icon name="arrow-left" size="sm" /> Back</button></div>
  </div>
</template>
