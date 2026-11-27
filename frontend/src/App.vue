<script setup>
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from './components/Icon.vue'
import ScanField from './components/ScanField.vue'
import { net, post } from './lib/api'
import { can, clearSession, store } from './lib/store'
import { closeDialog, dialog, dismissToast, theme, applyTheme, toasts } from './lib/ui'
import { queue } from './lib/offline/queue'
import { codeIndex, refreshIndex } from './lib/offline/codeindex'
import { emitScan } from './lib/scanner/bus'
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
  router.push({ name: 'login' })
}
function cycleTheme() {
  applyTheme({ auto: 'light', light: 'dark', dark: 'auto' }[theme.mode] || 'auto')
}
function openStandalone() {
  window.open(location.href, '_blank', 'noopener')
}
const themeIcon = computed(() => ({ auto: 'theme-light-dark', light: 'white-balance-sunny', dark: 'weather-night' })[theme.mode])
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
          <ScanField v-model="search" placeholder="Search or scan…" :camera="false" :replace-on-scan="true" @enter="onSearchEnter" @scan="onSearchScan" />
        </div>
        <RouterLink v-if="queue.pending || queue.errors || !net.online" to="/queue" class="btn ghost small" :title="net.online ? 'Sync queue' : 'Offline'">
          <Icon :name="net.online ? 'cloud-sync' : 'cloud-off-outline'" size="sm" />
          <span v-if="queue.pending" class="badge" style="background: var(--warning)">{{ queue.pending }}</span>
          <span v-if="queue.errors" class="badge">{{ queue.errors }}</span>
        </RouterLink>
        <span class="scanner-status hide-mobile" :title="wedgeState.focused ? 'Scanner input goes to this window' : 'Click here so the scanner types into QuickIMS'">
          <span class="led" :class="{ on: wedgeState.focused }"></span>
          <Icon :name="serial.connected ? 'serial-port' : 'barcode-scan'" size="sm" />
        </span>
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
        <div class="modal">
          <div class="list" @click="menuOpen = false">
            <RouterLink class="list-item" to="/workflows"><Icon name="play" /> Workflows</RouterLink>
            <RouterLink class="list-item" to="/count"><Icon name="counter" /> Free mode (counter)</RouterLink>
            <RouterLink class="list-item" to="/labels"><Icon name="label-outline" /> Labels</RouterLink>
            <RouterLink class="list-item" to="/activity"><Icon name="history" /> Activity</RouterLink>
            <RouterLink class="list-item" to="/queue"><Icon name="cloud-sync" /> Sync queue <span v-if="queue.pending + queue.errors" class="badge">{{ queue.pending + queue.errors }}</span></RouterLink>
            <RouterLink class="list-item" to="/me"><Icon name="cog" /> This device (scanner, printer)</RouterLink>
            <RouterLink v-if="can.admin()" class="list-item" to="/settings"><Icon name="shield-account" /> Administration</RouterLink>
            <a class="list-item" href="#" @click.prevent="cycleTheme"><Icon :name="themeIcon" /> Theme: {{ theme.mode }}</a>
            <a class="list-item" href="#" @click.prevent="logout"><Icon name="logout" /> Sign out ({{ store.me?.display_name }})</a>
          </div>
        </div>
      </div>
    </template>

    <div class="toasts" aria-live="polite">
      <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" @click="dismissToast(t.id)">
        <span class="grow">{{ t.message }}</span>
        <button v-if="t.action" class="btn small" type="button" @click.stop="t.action.run(); dismissToast(t.id)">{{ t.action.label }}</button>
      </div>
    </div>

    <div v-if="dialog.open" class="modal-backdrop" @mousedown.self="closeDialog(false)">
      <div class="modal" role="alertdialog">
        <div class="modal-head"><h2>{{ dialog.title }}</h2></div>
        <p v-if="dialog.message" style="white-space: pre-line">{{ dialog.message }}</p>
        <div class="modal-foot">
          <button class="btn" type="button" @click="closeDialog(false)">Cancel</button>
          <button class="btn" :class="dialog.danger ? 'danger solid' : 'primary'" type="button" @click="closeDialog(true)">{{ dialog.confirmText }}</button>
        </div>
      </div>
    </div>
  </div>
</template>
