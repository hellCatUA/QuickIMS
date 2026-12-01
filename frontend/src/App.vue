<script setup>
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from './components/Icon.vue'
import ScanField from './components/ScanField.vue'
import { net, post } from './lib/api'
import { can, clearSession, store } from './lib/store'
import { markSignedOut } from './lib/signin'
import { openStandalone } from './lib/embedded'
import { closeDialog, dialog, dismissToast, theme, applyTheme, toasts, vLiftToasts } from './lib/ui'
import { queue } from './lib/offline/queue'
import { codeIndex, refreshIndex } from './lib/offline/codeindex'
import { emitScan } from './lib/scanner/bus'
import { hw, hwSettings, readSettings } from './lib/scanner/honeywell'
import { serial } from './lib/scanner/serial'
import { wedgeState } from './lib/scanner/wedge'

const route = useRoute()
const router = useRouter()
const search = ref('')
const menuOpen = ref(false)
const bare = computed(() => route.meta.bare || !store.me)

watch(
  () => store.me?.id,
  (id) => {
    if (id) refreshIndex()
  },
  { immediate: true },
)
watch(() => net.online, (on) => on && store.me && refreshIndex())
// Keep this device's copy of codes fresh (cheap: the server answers 304 when nothing changed).
setInterval(() => net.online && store.me && refreshIndex(), 5 * 60 * 1000)

function onSearchEnter(value) {
  const v = value.trim()
  if (!v) return
  router.push({ name: 'items', query: { q: v } })
}
function onSearchScan(value) {
  search.value = ''
  emitScan(value, 'keyboard')
}
async function logout() {
  try {
    await post('/api/auth/logout')
  } catch {
    /* offline */
  }
  clearSession()
  // not straight back in through "Sign in automatically", and the local account form stays reachable
  markSignedOut()
  router.push({ name: 'login', query: { manual: '1' } })
}
function cycleTheme() {
  applyTheme({ auto: 'light', light: 'dark', dark: 'auto' }[theme.mode] || 'auto')
}
const themeIcon = computed(() => ({ auto: 'theme-light-dark', light: 'white-balance-sunny', dark: 'weather-night' })[theme.mode])

// Top-bar scanner indicator: the COM (USB Serial) scanner's state when one is connected, else
// whether a keyboard-mode scanner types into this window. Links to the scanner settings.
const COM_STATUS = { disconnected: 'Not connected', checking: 'Checking…', ready: 'Ready', 'no-reply': 'Connected — no replies to commands', error: 'Error' }
const COM_LED = { ready: 'var(--success)', checking: 'var(--warning)', 'no-reply': 'var(--warning)', error: 'var(--danger)' }
// The Scanner page also where the browser hides Web Serial because of plain http://: it explains that HTTPS is needed.
const scannerPage = computed(() => serial.supported || !serial.secure)
const scannerTitle = computed(() => {
  const lines = []
  if (serial.connected) {
    lines.push(`COM scanner: ${COM_STATUS[hw.status] || hw.status}`)
    const id = hw.identity
    const name = [id?.model, id?.serialNumber && `S/N ${id.serialNumber}`].filter(Boolean).join(' · ')
    if (name) lines.push(name)
    if (hw.values.USBACK === '1') lines.push('ACK/NAK mode is on - scans may stop or repeat')
    // a test value the scanner did not confirm putting back (hw.restores, of this scanner)
    const sn = id?.serialNumber || ''
    if (Object.values(hw.restores).some((e) => !sn || !e.serialNumber || e.serialNumber === sn)) lines.push('A test value is not put back yet - see the scanner settings')
  } else {
    if (serial.supported) lines.push('COM scanner: Not connected')
    lines.push(wedgeState.focused ? 'Keyboard-mode scanner input goes to this window' : 'Click into QuickIMS so a keyboard-mode scanner types here')
  }
  lines.push(scannerPage.value ? 'Open the scanner settings' : 'Open the device settings')
  return lines.join('\n')
})

// The scanner's USB Serial options ACK/NAK mode and CTS/RTS emulation (User Guide p. 12, off from the factory).
// The guide does not describe ACK/NAK mode over USB; over RS232 the scanner then waits for ACK or NAK after
// every scan (p. 31-32), which QuickIMS does not send. Read them on every connection, once QuickIMS has asked
// the scanner for its settings (hello() sends its commands back to back), so every page can warn - not only
// the Connection tab. Not when "Ask the scanner for its settings on connect" is off.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let usbCheck = 0
watch(
  () => hw.status === 'ready' && serial.connected,
  async (ready) => {
    const mine = ++usbCheck
    if (!ready || !hwSettings.autoHello) return
    for (let quiet = 0; quiet < 150; quiet = hw.busy ? 0 : quiet + 50) {
      await sleep(50)
      if (mine !== usbCheck || hw.status !== 'ready') return
    }
    const want = ['USBACK', 'USBCTS'].filter((k) => hw.values[k] === undefined && !hw.unsupported[k])
    if (want.length) readSettings(want).catch(() => {})
  },
)
const scannerLed = computed(() => (serial.connected ? { background: COM_LED[hw.status] || 'var(--border-strong)' } : null))
</script>

<template>
  <div class="app" :class="{ embedded: store.embedded }">
    <template v-if="bare">
      <RouterView />
    </template>
    <template v-else>
      <header class="topbar">
        <RouterLink to="/" class="brand"><img src="/icon.svg" alt="" /> <span class="hide-mobile">{{ store.config.org_name || 'QuickIMS' }}</span></RouterLink>
        <div class="search">
          <ScanField v-model="search" placeholder="Search or scan…" :camera="false" :replace-on-scan="true" :trigger-into-field="false" @enter="onSearchEnter" @scan="onSearchScan" />
        </div>
        <RouterLink v-if="queue.pending || queue.errors || !net.online" to="/queue" class="btn ghost small" :title="net.online ? 'Sync queue' : 'Offline'">
          <Icon :name="net.online ? 'cloud-sync' : 'cloud-off-outline'" size="sm" />
          <span v-if="queue.pending" class="badge" style="background: var(--warning)">{{ queue.pending }}</span>
          <span v-if="queue.errors" class="badge">{{ queue.errors }}</span>
        </RouterLink>
        <RouterLink
          class="scanner-status hide-mobile"
          data-testid="topbar-scanner"
          :to="scannerPage ? '/me/scanner' : '/me'"
          :title="scannerTitle"
          :aria-label="scannerTitle.replace(/\n/g, '. ')"
        >
          <span class="led" :class="{ on: !serial.connected && wedgeState.focused }" :style="scannerLed"></span>
          <Icon :name="serial.connected ? 'serial-port' : 'barcode-scan'" size="sm" />
        </RouterLink>
        <button v-if="store.embedded" class="btn ghost icon-only small" type="button" title="Open in new tab (needed for the camera)" @click="openStandalone">
          <Icon name="open-in-new" size="sm" />
        </button>
        <button class="btn ghost icon-only small hide-desktop" type="button" title="Menu" @click="menuOpen = !menuOpen"><Icon name="menu" /></button>
      </header>

      <div v-if="store.fromCache" class="notice warn small" style="margin: 0; border-radius: 0">
        <Icon name="cloud-off-outline" size="sm" /> Offline - showing saved data. Scans and workflow actions are queued and sent when the connection is back.
      </div>

      <div class="layout">
        <nav class="sidebar">
          <RouterLink to="/" exact-active-class="router-link-active"><Icon name="home" /> Home</RouterLink>
          <RouterLink to="/scan"><Icon name="barcode-scan" /> Scan</RouterLink>
          <RouterLink to="/count"><Icon name="counter" /> Free mode</RouterLink>
          <RouterLink to="/items"><Icon name="cube-outline" /> Items</RouterLink>
          <RouterLink to="/locations"><Icon name="map-marker" /> Locations</RouterLink>
          <RouterLink to="/workflows"><Icon name="play" /> Workflows</RouterLink>
          <RouterLink to="/labels"><Icon name="label-outline" /> Labels</RouterLink>
          <RouterLink to="/activity"><Icon name="history" /> Activity</RouterLink>
          <RouterLink to="/queue"><Icon name="cloud-sync" /> Sync <span v-if="queue.pending + queue.errors" class="badge">{{ queue.pending + queue.errors }}</span></RouterLink>
          <div class="section">You</div>
          <RouterLink to="/me"><Icon name="cog" /> This device</RouterLink>
          <RouterLink v-if="scannerPage" to="/me/scanner" data-testid="nav-scanner"><Icon name="serial-port" /> Scanner</RouterLink>
          <RouterLink v-if="can.admin()" to="/settings"><Icon name="shield-account" /> Administration</RouterLink>
          <a href="#" @click.prevent="cycleTheme"><Icon :name="themeIcon" /> Theme: {{ theme.mode }}</a>
          <a href="#" @click.prevent="logout"><Icon name="logout" /> Sign out <span class="muted small truncate">{{ store.me?.display_name }}</span></a>
          <div class="section">Index</div>
          <div class="tiny muted" style="padding: 0 0.75rem">{{ codeIndex.items }} items · {{ codeIndex.locations }} locations on this device</div>
        </nav>

        <main class="content">
          <RouterView />
        </main>
      </div>

      <nav class="bottomnav">
        <RouterLink to="/" exact-active-class="router-link-active"><Icon name="home" />Home</RouterLink>
        <RouterLink to="/items"><Icon name="cube-outline" />Items</RouterLink>
        <RouterLink to="/scan" class="scan-btn"><Icon name="barcode-scan" />Scan</RouterLink>
        <RouterLink to="/locations"><Icon name="map-marker" />Places</RouterLink>
        <a href="#" @click.prevent="menuOpen = !menuOpen"><Icon name="menu" />More</a>
      </nav>

      <div v-if="menuOpen" class="modal-backdrop" @click.self="menuOpen = false">
        <div v-lift-toasts:dialog class="modal">
          <div class="list" @click="menuOpen = false">
            <RouterLink class="list-item" to="/workflows"><Icon name="play" /> Workflows</RouterLink>
            <RouterLink class="list-item" to="/count"><Icon name="counter" /> Free mode (counter)</RouterLink>
            <RouterLink class="list-item" to="/labels"><Icon name="label-outline" /> Labels</RouterLink>
            <RouterLink class="list-item" to="/activity"><Icon name="history" /> Activity</RouterLink>
            <RouterLink class="list-item" to="/queue"><Icon name="cloud-sync" /> Sync queue <span v-if="queue.pending + queue.errors" class="badge">{{ queue.pending + queue.errors }}</span></RouterLink>
            <RouterLink class="list-item" to="/me"><Icon name="cog" /> This device (scanner, printer)</RouterLink>
            <RouterLink v-if="scannerPage" class="list-item" to="/me/scanner" data-testid="menu-scanner">
              <Icon name="serial-port" /> <span class="grow">Scanner settings (sounds, photo, lab)</span>
              <span v-if="serial.connected" class="chip tiny" :class="{ ok: hw.status === 'ready', warn: hw.status === 'no-reply' || hw.status === 'checking', err: hw.status === 'error' }">{{ COM_STATUS[hw.status] || hw.status }}</span>
            </RouterLink>
            <RouterLink v-if="can.admin()" class="list-item" to="/settings"><Icon name="shield-account" /> Administration</RouterLink>
            <a class="list-item" href="#" @click.prevent="cycleTheme"><Icon :name="themeIcon" /> Theme: {{ theme.mode }}</a>
            <a class="list-item" href="#" @click.prevent="logout"><Icon name="logout" /> Sign out ({{ store.me?.display_name }})</a>
          </div>
        </div>
      </div>
    </template>

    <!-- placed by lib/ui.js (v-lift-toasts): never over a sticky bar's buttons or an open dialog -->
    <div v-lift-toasts:box class="toasts" aria-live="polite">
      <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" @click="dismissToast(t.id)">
        <span class="grow">{{ t.message }}</span>
        <button v-if="t.action" class="btn small" type="button" @click.stop="t.action.run(); dismissToast(t.id)">{{ t.action.label }}</button>
      </div>
    </div>

    <div v-if="dialog.open" class="modal-backdrop" @mousedown.self="closeDialog(dialog.dismiss)">
      <div v-lift-toasts:dialog class="modal" role="alertdialog">
        <div class="modal-head"><h2>{{ dialog.title }}</h2></div>
        <p v-if="dialog.message" style="white-space: pre-line">{{ dialog.message }}</p>
        <div class="modal-foot">
          <button class="btn" type="button" data-testid="dialog-cancel" @click="closeDialog(false)">{{ dialog.cancelText }}</button>
          <button class="btn" :class="dialog.danger ? 'danger solid' : 'primary'" type="button" data-testid="dialog-confirm" @click="closeDialog(true)">{{ dialog.confirmText }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* The confirm dialog's buttons are touch targets of at least 44 px on phones and touch screens (design principle 9),
   like the bars and sheets of the app's newer screens; desktops keep the usual 38 px. */
@media (max-width: 639px), (pointer: coarse) {
  .modal-foot .btn { min-height: 44px; }
}
</style>
