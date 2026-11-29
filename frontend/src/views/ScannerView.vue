<script setup>
// Settings of the Honeywell scanner in USB Serial (COM port) mode: connection, sounds, scanning,
// codes, photo, Lab and advanced. Route /me/scanner; the tab is in ?tab=.
// Changes to the scanner are drafts until saved (components/scanner/scannerPage.js); leaving the
// page puts back any sound that is only being tried. Scans that arrive while the page is open are
// listed here instead of opening the scan page.
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import SerialProblem from '@/components/SerialProblem.vue'
import ScannerSounds from '@/components/scanner/ScannerSounds.vue'
import ScannerScanning from '@/components/scanner/ScannerScanning.vue'
import ScannerCodes from '@/components/scanner/ScannerCodes.vue'
import ScannerPhotoSettings from '@/components/scanner/ScannerPhotoSettings.vue'
import ScannerLab from '@/components/scanner/ScannerLab.vue'
import ScannerAdvanced from '@/components/scanner/ScannerAdvanced.vue'
import ScannerRestoreNotice from '@/components/scanner/ScannerRestoreNotice.vue'
import { ACTIONS, applySettings, hello, hw, hwSettings, keysIn, revinf, runAction } from '@/lib/scanner/honeywell'
import {
  DIALOUT_COMMAND,
  choosePort,
  connectSerial,
  disconnectSerial,
  forgetSerial,
  serial,
  serialAllowedHere,
  serialUnavailable,
  wrongPortHint,
} from '@/lib/scanner/serial'
import { scanSettings } from '@/lib/scanner/settings'
import { store } from '@/lib/store'
import { openStandalone } from '@/lib/embedded'
import { confirmDialog, copyText, fmtDate, toast, toastError } from '@/lib/ui'
import {
  CENTERING_BOUNDS,
  STATUS_TEXT,
  ensureRead,
  markPrepared,
  pageScans,
  preparedAt,
  problemsOf,
  restoreScanner,
  useDraft,
  useLeaveGuard,
  useScanCapture,
  visibleText,
  whenIdle,
} from '@/components/scanner/scannerPage'

const route = useRoute()
const router = useRouter()
useScanCapture()
useLeaveGuard() // unsaved changes: a toast when leaving the page, the browser asks before a reload

const serialOk = computed(() => serial.supported && serialAllowedHere())
const unavailable = computed(() => serialUnavailable())
const ready = computed(() => hw.status === 'ready')

// ---- tabs ------------------------------------------------------------------------------------------
const drafts = { sounds: useDraft('sounds'), scanning: useDraft('scanning'), codes: useDraft('codes') }
const TABS = [
  { id: 'connection', label: 'Connection', icon: 'usb-port' },
  { id: 'sounds', label: 'Sounds', icon: 'volume-high' },
  { id: 'scanning', label: 'Scanning', icon: 'barcode-scan' },
  { id: 'codes', label: 'Codes', icon: 'qrcode' },
  { id: 'photo', label: 'Photo', icon: 'camera-iris' },
  { id: 'lab', label: 'Lab', icon: 'flask' },
  { id: 'advanced', label: 'Advanced', icon: 'tune' },
]
const defaultTab = computed(() => (['ready', 'checking'].includes(hw.status) ? 'sounds' : 'connection'))
const tab = computed({
  get: () => (TABS.some((t) => t.id === route.query.tab) ? route.query.tab : defaultTab.value),
  set: (id) => router.replace({ query: { ...route.query, tab: id } }),
})
const unsaved = (id) => !!drafts[id] && (drafts[id].dirty || drafts[id].testing)
// Test values QuickIMS still has to put back (hw.restores): the Sounds, Scanning and Photo tabs show those of their
// own tests next to their controls; the header shows the others, so no tab hides them (like ACK/NAK mode).
const TAB_RESTORES = { sounds: ['DFM_EN', 'DFMDEC'], scanning: ['TRGSSW'], photo: ['TRGSSW'] }
const headerRestores = computed(() => Object.keys(hw.restores).filter((k) => !(TAB_RESTORES[tab.value] || []).includes(k)))
// On a phone the tab strip scrolls sideways: keep the open tab visible in it.
const tabsEl = ref(null)
watch(
  tab,
  async (id) => {
    await nextTick()
    tabsEl.value?.querySelector(`[data-testid="tab-${id}"]`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  },
  { immediate: true },
)

// ---- header ------------------------------------------------------------------------------------------
const STATUS = {
  disconnected: { text: 'Not connected', cls: '', icon: 'serial-port' },
  checking: { text: 'Checking…', cls: 'info', icon: 'sync' },
  ready: { text: 'Ready', cls: 'ok', icon: 'check-circle' },
  'no-reply': { text: 'Connected — no replies to commands', cls: 'warn', icon: 'alert-outline' },
  error: { text: 'Error', cls: 'err', icon: 'alert-circle' },
}
const status = computed(() => {
  if (hw.status === 'disconnected' && serial.connecting) return { text: 'Connecting…', cls: 'info', icon: 'sync' }
  return STATUS[hw.status] || STATUS.disconnected
})
const identityText = computed(() => {
  const id = hw.identity
  if (id && (id.model || id.serialNumber || id.firmware)) return [id.model, id.serialNumber && `S/N ${id.serialNumber}`, id.firmware].filter(Boolean).join(' · ')
  if (id?.text) return id.text.split('\n')[0]
  if (hw.status === 'checking') return 'Reading the scanner information…'
  if (ready.value) return 'The scanner did not report its model or serial number'
  if (hw.status === 'no-reply') return 'Model unknown - the scanner does not answer commands'
  return 'Unknown scanner'
})
const lastScan = computed(() => pageScans[0] || null)

async function connect() {
  const ok = await connectSerial({ prompt: true })
  // a problem with its steps is shown under the header
  if (!ok && serial.error && !serial.problem) toast(serial.error, 'err')
}
// Put back sounds that are only being tried while the scanner can still be reached.
const putBack = () => Promise.race([restoreScanner().catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
async function disconnect() {
  await putBack()
  await disconnectSerial()
}
// No await before choosePort(): the browser opens its port list only during the click.
function choose(all = false) {
  choosePort({ all, beforeSwitch: putBack })
}
async function forget() {
  const r = await forgetSerial({ beforeClose: putBack })
  if (r.forgotten) toast('QuickIMS forgot this port. Press Connect to pick the scanner again.', 'ok')
  else if (r.port) toast('The port is closed, but this browser cannot forget it: remove it in the site settings (the icon left of the address).', 'warn')
}

// Everything the settings tabs show, plus the window of single code centering.
const ALL_KEYS = [...keysIn('sound'), ...keysIn('scanning'), ...keysIn('codes'), ...keysIn('maintenance'), ...CENTERING_BOUNDS, 'USBACK', 'USBCTS']
const reloading = ref(false)
async function reload() {
  reloading.value = true
  try {
    await revinf()
    const n = await ensureRead(ALL_KEYS, { force: true })
    if (n) toast(`Read ${n} settings from the scanner`, 'ok')
    else toast('The scanner did not report its settings', 'warn')
  } catch (e) {
    toastError(e)
  } finally {
    reloading.value = false
  }
}

// ---- connection tab ----------------------------------------------------------------------------------
const check = ref(null) // { running } | { status, ms, at }
async function checkConnection() {
  check.value = { running: true }
  try {
    const r = await hello()
    check.value = { status: r.status, ms: r.ms, at: Date.now() }
  } catch (e) {
    check.value = null
    toastError(e)
  }
}
const checkText = computed(() => {
  const c = check.value
  if (!c) return ''
  if (c.running) return 'Checking…'
  if (c.status === 'ready') return `The scanner answered in ${c.ms} ms.`
  if (c.status === 'no-reply') return 'No reply - the scanner does not answer commands.'
  if (c.status === 'disconnected') return 'The scanner is not connected.'
  return 'The check failed.'
})

const prepare = ref(null) // { status, at }
async function prepareScanner() {
  const ok = await confirmDialog(
    'Prepare the scanner for QuickIMS?',
    'QuickIMS sends one command, saved on the scanner: add a CR after every scan (VSUFCR, User Guide p. 125), so QuickIMS knows exactly where a scan ends.\nThis replaces any other suffix programmed on the scanner.',
    { confirmText: 'Prepare scanner' },
  )
  if (!ok) return
  try {
    const r = await runAction(ACTIONS.addCrSuffix.body)
    prepare.value = { status: r.status, at: new Date().toISOString() }
    if (r.status === 'ack') {
      markPrepared()
      toast('Done - the scanner now sends a CR after every scan', 'ok')
    } else toast(`The scanner was not prepared - ${STATUS_TEXT[r.status] || r.status}`, 'err')
  } catch (e) {
    toastError(e)
  }
}
// The stored mark (per scanner) only: a factory reset forgets it.
const preparedOn = computed(() => preparedAt())

// USB serial options of the scanner (User Guide p. 12): only read, to explain odd behavior. App.vue reads
// them on every connection; this tab reads them again if they are not known yet (e.g. "ask on connect" off).
const usbAck = computed(() => hw.values.USBACK ?? null)
const usbCts = computed(() => hw.values.USBCTS ?? null)
watch(
  [tab, () => hw.status],
  async ([t, s]) => {
    if (t !== 'connection' || s !== 'ready') return
    await whenIdle()
    if (hw.status === 'ready') ensureRead(['USBACK', 'USBCTS'], { tables: ['active'] })
  },
  { immediate: true },
)
async function usbAckOff() {
  const ok = await confirmDialog('Turn off ACK/NAK mode?', 'Saved on the scanner (USBACK0, the factory default, User Guide p. 12). QuickIMS does not answer scans with ACK/NAK.', { confirmText: 'Turn off' })
  if (!ok) return
  try {
    const bad = problemsOf(await applySettings({ USBACK: '0' }))
    toast(bad ? `Not saved - ${bad}` : 'ACK/NAK mode is off', bad ? 'err' : 'ok')
  } catch (e) {
    toastError(e)
  }
}

// QuickIMS-side settings: only valid numbers are stored.
function setNumber(obj, key, min, max) {
  return (e) => {
    const n = Math.round(Number(e.target.value))
    if (e.target.value !== '' && Number.isFinite(n) && n >= min && n <= max) obj[key] = n
    else e.target.value = obj[key]
  }
}
const setIdleFlush = setNumber(hwSettings, 'idleFlushMs', 20, 2000)
const setTimeoutMs = setNumber(hwSettings, 'commandTimeoutMs', 300, 10000)

// Troubleshooting tips, opened from the "Troubleshooting" link of a connection problem (?tips=1).
const tipsOpen = ref(false)
const tipsEl = ref(null)
watch(
  () => route.query.tips,
  async (v) => {
    if (!v) return
    tipsOpen.value = true
    // after the router's own scroll to the top of the page
    await new Promise((r) => setTimeout(r, 120))
    tipsEl.value?.scrollIntoView?.({ block: 'start' })
  },
  { immediate: true },
)
const UDEV_RULE_COMMAND = `echo 'SUBSYSTEM=="tty", ATTRS{idVendor}=="0c2e", ENV{ID_MM_DEVICE_IGNORE}="1"' | sudo tee /etc/udev/rules.d/99-honeywell-scanner.rules`
const UDEV_RELOAD_COMMAND = 'sudo udevadm control --reload-rules'
const SNAP_COMMAND = 'sudo snap connect chromium:raw-usb'

const steps = computed(() => [
  { id: 'browser', done: serialOk.value, title: 'Chrome or Edge on a computer, QuickIMS in its own tab over HTTPS', help: 'Web Serial is not available in Safari, on iPhone/iPad or inside the Nextcloud frame.' },
  {
    id: 'driver', done: serial.connected, title: 'Windows: install the Honeywell USB serial driver first',
    help: 'Install it before you scan the "USB Serial" code - with an old driver or none the scanner may stop scanning (User Guide p. 12). Mac and Linux use their built-in driver.',
  },
  { id: 'mode', done: serial.connected, title: 'Scan the "USB Serial" code in the User Guide (p. 12)', help: 'The scanner then shows up as a COM port. No baud rate or other settings are needed.' },
  {
    id: 'port', done: serial.connected, title: 'Press Connect and pick the scanner\'s port once',
    help: 'The browser lists Honeywell devices (Show all ports, below, lists every serial port). QuickIMS reconnects to that port automatically afterwards.',
  },
  { id: 'answer', done: ready.value, title: 'Check that the scanner answers commands', help: 'Needed for the settings on this page. Scans work without it.' },
  { id: 'prepare', done: !!preparedOn.value, title: 'Prepare the scanner for QuickIMS', help: 'A CR after every scan, so QuickIMS knows where each scan ends.' },
])

const policyExample = computed(() => `[{"devices":[{"vendor_id":3118}],"urls":["${location.origin}"]}]`)

onBeforeUnmount(() => {
  // Leaving the page: a sound that is only being tried goes back (drafts stay for later).
  restoreScanner().catch(() => {})
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Scanner</h1>
      <RouterLink to="/me" class="btn ghost small"><Icon name="arrow-left" size="sm" /> This device</RouterLink>
    </div>

    <div v-if="!serialOk" class="card" data-testid="scanner-unsupported">
      <div class="card-head"><Icon name="serial-port" /><h2>Scanner over USB serial (COM port)</h2></div>
      <p data-testid="scanner-unavailable-reason">{{ unavailable?.text }} Keyboard mode works everywhere.</p>
      <p class="small muted">
        The scanner settings on this page need the Web Serial API: Chrome or Edge on Windows, macOS, Linux or ChromeOS, with QuickIMS opened over
        HTTPS in its own tab. Safari, iPhone and iPad do not have it.
      </p>
      <div class="btn-row">
        <button v-if="store.embedded" class="btn primary" type="button" @click="openStandalone"><Icon name="open-in-new" size="sm" /> Open QuickIMS in a new tab</button>
        <RouterLink to="/me" class="btn">Keyboard-mode scanner settings</RouterLink>
      </div>
    </div>

    <template v-else>
      <!-- header card -->
      <div class="card scanner-head">
        <div class="row wrap">
          <span class="chip" :class="status.cls" data-testid="scanner-status">
            <Icon :name="status.icon" size="sm" :class="{ spin: status.icon === 'sync' }" /> {{ status.text }}
          </span>
          <span class="spacer" />
          <template v-if="!serial.connected">
            <button class="btn primary small" type="button" data-testid="scanner-connect" :disabled="serial.connecting" @click="connect">
              <Icon name="usb-port" size="sm" /> Connect…
            </button>
          </template>
          <template v-else>
            <button class="btn small" type="button" data-testid="scanner-refresh" :disabled="!ready || hw.busy || reloading" @click="reload">
              <Icon name="refresh" size="sm" :class="{ spin: reloading }" /> Reload from scanner
            </button>
            <button class="btn small" type="button" data-testid="scanner-disconnect" @click="disconnect"><Icon name="close" size="sm" /> Disconnect</button>
          </template>
        </div>
        <div class="row wrap small port-row">
          <span v-if="serial.connected" class="muted" data-testid="scanner-port"><Icon name="usb-port" size="sm" /> {{ serial.info }}</span>
          <span v-else class="muted">Honeywell Xenon Ultra 1960g (or another Honeywell scanner) set to "USB Serial". Press Connect and pick its port.</span>
          <span class="row port-actions">
            <button class="btn ghost small" type="button" data-testid="scanner-choose-port" :disabled="serial.connecting" @click="choose()">
              <Icon name="swap-horizontal" size="sm" /> Choose another port…
            </button>
            <button v-if="serial.connected" class="btn ghost small" type="button" data-testid="scanner-forget-port" :disabled="serial.connecting" @click="forget">
              <Icon name="close-circle" size="sm" /> Forget this port
            </button>
          </span>
        </div>
        <div v-if="serial.connected" class="scanner-identity" data-testid="scanner-identity">
          <Icon name="identifier" size="sm" /> <span>{{ identityText }}</span>
        </div>
        <div v-if="hw.busy || lastScan" class="row wrap small muted head-extra">
          <span v-if="hw.busy" data-testid="scanner-busy"><Icon name="sync" size="sm" class="spin" /> {{ hw.busyLabel || 'Working…' }}</span>
          <span v-if="lastScan" data-testid="scanner-last-scan">
            Last scan: <span class="mono" style="color: var(--text); overflow-wrap: anywhere">{{ visibleText(lastScan.value) }}</span>
          </span>
        </div>
        <SerialProblem v-if="serial.problem" class="mt mb0" tips-link :before-switch="putBack" />
        <div v-else-if="serial.error && !serial.connected" class="small" style="color: var(--danger); margin-top: 0.4rem" data-testid="scanner-error">{{ serial.error }}</div>
        <div v-if="usbAck === '1'" class="notice warn mt mb0" data-testid="scanner-usback-warning">
          <Icon name="alert-outline" size="sm" />
          <div class="small">
            ACK/NAK mode is on (User Guide p. 12; its behavior is not described there). QuickIMS does not answer scans with ACK/NAK - if scans
            stop or repeat, turn it off.
            <button class="btn small" type="button" data-testid="scanner-usback-off" :disabled="hw.busy" @click="usbAckOff">Turn off</button>
          </div>
        </div>
        <ScannerRestoreNotice v-if="headerRestores.length" class="mt mb0" :keys="headerRestores" data-testid="scanner-header-restore-notice" />

        <div v-if="hw.status === 'no-reply'" class="notice warn mt mb0" data-testid="scanner-no-reply">
          <Icon name="alert-outline" size="sm" />
          <div class="small">
            <strong>The scanner is connected, but it does not answer commands.</strong> Scans still arrive; the settings on this page need answers.
            <ol style="margin: 0.4rem 0 0.4rem 1.1rem; padding: 0">
              <li data-testid="scanner-wrong-port">
                {{ wrongPortHint() }}
                <button class="btn small" type="button" data-testid="scanner-no-reply-choose" :disabled="serial.connecting" @click="choose()">Choose another port…</button>
              </li>
              <li>Scan the "USB Serial" code in the User Guide (p. 12) - the scanner may be in another serial mode.</li>
              <li>Windows: make sure the Honeywell USB serial driver is installed.</li>
              <li>Scanners of other brands do not understand Honeywell commands - they can still be used for scanning.</li>
              <li>Then press <strong>Check connection</strong> on the Connection tab.</li>
            </ol>
          </div>
        </div>
        <div v-else-if="hw.status === 'error'" class="notice error mt mb0">
          <Icon name="alert-circle" size="sm" />
          <span class="small">Commands could not be sent to the scanner. Unplug it, plug it in again and press Connect.</span>
        </div>
      </div>

      <nav ref="tabsEl" class="tabs" role="tablist" aria-label="Scanner settings">
        <button
          v-for="t in TABS"
          :key="t.id"
          type="button"
          role="tab"
          :class="{ active: tab === t.id }"
          :aria-selected="tab === t.id"
          :data-testid="`tab-${t.id}`"
          @click="tab = t.id"
        >
          <Icon :name="t.icon" size="sm" /> {{ t.label }}<span v-if="unsaved(t.id)" class="unsaved-dot" title="Unsaved changes" />
        </button>
      </nav>

      <!-- Connection -->
      <div v-if="tab === 'connection'">
        <section class="card">
          <div class="card-head"><Icon name="format-list-checks" /><h2>First-time setup</h2></div>
          <ol class="steps-list">
            <li v-for="(s, i) in steps" :key="s.id" :class="{ done: s.done }" :data-testid="`setup-step-${s.id}`">
              <span class="step-mark"><Icon v-if="s.done" name="check" size="sm" /><template v-else>{{ i + 1 }}</template></span>
              <div style="flex: 1; min-width: 0">
                <div class="strong">{{ s.title }}</div>
                <div class="small muted">{{ s.help }}</div>
                <div v-if="s.id === 'answer'" class="btn-row" style="margin-top: 0.4rem">
                  <button class="btn small" type="button" data-testid="scanner-check" :disabled="!serial.connected || check?.running || hw.busy" @click="checkConnection">
                    <Icon name="pulse" size="sm" /> Check connection
                  </button>
                  <span v-if="checkText" class="small" data-testid="scanner-check-result">{{ checkText }}</span>
                  <span v-else-if="hw.rttMs != null" class="small muted">Last answer in {{ hw.rttMs }} ms</span>
                </div>
                <div v-if="s.id === 'prepare'" class="btn-row" style="margin-top: 0.4rem">
                  <button class="btn small" type="button" data-testid="scanner-prepare" :disabled="!ready || hw.busy" @click="prepareScanner">
                    <Icon name="wrench" size="sm" /> Prepare scanner for QuickIMS
                  </button>
                  <span v-if="prepare && prepare.status !== 'ack'" class="small" style="color: var(--danger)" data-testid="scanner-prepare-result">
                    Not done - {{ STATUS_TEXT[prepare.status] || prepare.status }}
                  </span>
                  <span v-else-if="preparedOn" class="small" data-testid="scanner-prepare-result"><span class="chip ok tiny">Done</span> {{ fmtDate(preparedOn) }}</span>
                </div>
              </div>
            </li>
          </ol>
          <details ref="tipsEl" class="small" :open="tipsOpen" data-testid="scanner-tips" @toggle="tipsOpen = $event.target.open">
            <summary class="strong">Troubleshooting</summary>
            <ul class="tips">
              <li>
                <strong>"Could not open the serial port":</strong> the notice under the header lists the likely causes for this computer.
                Another QuickIMS tab or window, or another program (EZConfig, a serial terminal, another browser), may have the port open:
                close it, then press Connect.
              </li>
              <li>
                <strong>Linux - no access to the port</strong> (the usual cause on a new installation; serial ports such as
                <span class="mono">/dev/ttyACM0</span> belong to the group <span class="mono">dialout</span>). Add your user to it:
                <span class="cmd"><code>{{ DIALOUT_COMMAND }}</code><button class="btn ghost icon-only small" type="button" title="Copy the command" aria-label="Copy the command" @click="copyText(DIALOUT_COMMAND)"><Icon name="content-copy" size="sm" /></button></span>
                then log out and back in (or restart the computer): the new group only applies to a new login.
              </li>
              <li>
                <strong>Linux - the port is busy for a few seconds after plugging in:</strong> ModemManager may be checking it. This udev rule
                makes it leave Honeywell devices alone (advice from research, not tested with the 1960g):
                <span class="cmd"><code>{{ UDEV_RULE_COMMAND }}</code><button class="btn ghost icon-only small" type="button" title="Copy the command" aria-label="Copy the command" @click="copyText(UDEV_RULE_COMMAND)"><Icon name="content-copy" size="sm" /></button></span>
                then
                <span class="cmd"><code>{{ UDEV_RELOAD_COMMAND }}</code><button class="btn ghost icon-only small" type="button" title="Copy the command" aria-label="Copy the command" @click="copyText(UDEV_RELOAD_COMMAND)"><Icon name="content-copy" size="sm" /></button></span>
                and plug the scanner in again.
              </li>
              <li>
                <strong>Linux - Chromium installed as a snap</strong> (Ubuntu) needs
                <span class="cmd"><code>{{ SNAP_COMMAND }}</code><button class="btn ghost icon-only small" type="button" title="Copy the command" aria-label="Copy the command" @click="copyText(SNAP_COMMAND)"><Icon name="content-copy" size="sm" /></button></span>
                and a restart of Chromium. Google Chrome from its .deb package does not.
              </li>
              <li>
                <strong>Wrong device</strong> (connected, but no replies): QuickIMS opens the port picked last, else a Honeywell one.
                <em>Choose another port…</em> (top of the page) picks again - <em>Show all ports</em> also lists devices of other brands -
                and <em>Forget this port</em> takes back the browser's permission for it.
              </li>
              <li>
                The scanner is not in the port list: the list shows Honeywell devices only - <em>Show all ports…</em> (Connection, below) lists
                every serial port. In no list at all, the scanner is still in keyboard mode, or (Windows) the driver is missing.
              </li>
              <li><span class="mono">about://device-log</span> in Chrome or Edge shows serial devices and the exact error when a port does not open.</li>
              <li>
                Managed computers: an administrator can allow the scanner for this site with the Chrome policy
                <span class="mono">SerialAllowUsbDevicesForUrls</span>, e.g. <span class="mono" style="overflow-wrap: anywhere">{{ policyExample }}</span>
                (3118 = USB vendor id 0x0C2E, used by Honeywell scanners).
              </li>
            </ul>
          </details>
        </section>

        <section class="card">
          <div class="card-head"><Icon name="serial-port" /><h2>Connection</h2></div>
          <dl class="props">
            <dt>Port</dt>
            <dd class="row wrap" style="gap: 0.25rem 0.5rem">
              <span>{{ serial.connected ? serial.info : 'Not connected' }}</span>
              <button class="btn small" type="button" data-testid="conn-show-all-ports" :disabled="serial.connecting" @click="choose(true)">
                <Icon name="format-list-bulleted" size="sm" /> Show all ports…
              </button>
            </dd>
            <dt>Received / sent</dt>
            <dd>{{ serial.rxBytes }} / {{ serial.txBytes }} bytes</dd>
            <dt>Answer time</dt>
            <dd>{{ hw.rttMs != null ? `${hw.rttMs} ms` : '-' }}</dd>
            <template v-if="usbAck !== null || usbCts !== null">
              <dt>ACK/NAK mode</dt>
              <dd data-testid="conn-usback">
                {{ usbAck === '1' ? 'On' : usbAck === '0' ? 'Off (factory default)' : '-' }}
                <button v-if="usbAck === '1'" class="btn small" type="button" data-testid="conn-usback-off" :disabled="hw.busy" @click="usbAckOff">Turn off</button>
              </dd>
              <dt>CTS/RTS emulation</dt>
              <dd>{{ usbCts === '1' ? 'On' : usbCts === '0' ? 'Off (factory default)' : '-' }}</dd>
            </template>
          </dl>
        </section>

        <section class="card">
          <div class="card-head"><Icon name="cog" /><h2>QuickIMS settings for this scanner</h2><span class="small muted">this browser</span></div>
          <div class="form-grid two">
            <div class="field">
              <label class="check"><input v-model="scanSettings.serialAutoConnect" type="checkbox" data-testid="conn-autoconnect" /> Reconnect automatically</label>
              <span class="help">When the scanner is plugged in, or QuickIMS is opened, connect to the port picked before.</span>
            </div>
            <div class="field">
              <label class="check"><input v-model="hwSettings.autoHello" type="checkbox" data-testid="conn-autohello" /> Ask the scanner for its settings on connect</label>
              <span class="help">
                Reads the model, serial number, sound settings and ACK/NAK mode. Off: only checks that the scanner answers - and still reads
                Beep on BEL while confirmations play on the scanner, and checks test values that still have to be put back.
              </span>
            </div>
            <div class="field">
              <label class="check"><input v-model="hwSettings.triggerButton" type="checkbox" data-testid="conn-trigger-button" /> Show a trigger button in scan fields</label>
              <span class="help">A button next to scan fields that starts a scan on the scanner (when it is ready).</span>
            </div>
            <div class="field">
              <label for="hw-encoding">Text encoding of scans</label>
              <select id="hw-encoding" v-model="hwSettings.encoding" data-testid="conn-encoding">
                <option value="auto">Automatic (UTF-8, else Windows-1252)</option>
                <option value="utf-8">UTF-8</option>
                <option value="windows-1252">Windows-1252</option>
              </select>
              <span class="help">How the bytes of a scan become text. The encoding the scanner uses over USB Serial is not documented.</span>
            </div>
            <div class="field">
              <label for="hw-idle">End a scan without CR after (ms)</label>
              <input id="hw-idle" type="number" min="20" max="2000" step="10" data-testid="conn-idle-flush" :value="hwSettings.idleFlushMs" @change="setIdleFlush" />
              <span class="help">For scanners without a suffix: text that stops arriving for this long counts as one scan.</span>
            </div>
            <div class="field">
              <label for="hw-timeout">Wait for an answer to a command (ms)</label>
              <input id="hw-timeout" type="number" min="300" max="10000" step="100" data-testid="conn-timeout" :value="hwSettings.commandTimeoutMs" @change="setTimeoutMs" />
              <span class="help">After this time without an answer a command counts as not answered.</span>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><Icon name="barcode-scan" /><h2>Scans on this page</h2><span class="small muted">not saved, not opened</span></div>
          <div v-if="!pageScans.length" class="small muted">No scans yet. Scan something to see exactly what the scanner sends.</div>
          <div v-for="(s, i) in pageScans.slice(0, 8)" :key="`${s.at}-${i}`" class="result-row" data-testid="page-scan">
            <span class="chip tiny">{{ s.source }}</span>
            <span class="mono small" style="flex: 1; overflow-wrap: anywhere; min-width: 0">{{ visibleText(s.value) }}</span>
            <span class="tiny muted">{{ s.value.length }} chars</span>
          </div>
        </section>
      </div>

      <ScannerSounds v-else-if="tab === 'sounds'" />
      <ScannerScanning v-else-if="tab === 'scanning'" />
      <ScannerCodes v-else-if="tab === 'codes'" />
      <ScannerPhotoSettings v-else-if="tab === 'photo'" />
      <ScannerLab v-else-if="tab === 'lab'" />
      <ScannerAdvanced v-else-if="tab === 'advanced'" />
    </template>
  </div>
</template>

<style scoped>
.port-row { margin-top: 0.45rem; gap: 0.2rem 0.6rem; align-items: center; }
.port-row > .muted { display: inline-flex; align-items: center; gap: 0.3rem; }
.port-actions { gap: 0.25rem; flex-wrap: wrap; }
.port-actions .btn { padding-left: 0.3rem; padding-right: 0.4rem; }
.cmd { display: inline-flex; align-items: center; gap: 0.15rem; max-width: 100%; vertical-align: middle; }
.cmd code { font-size: 0.85em; padding: 0.1rem 0.35rem; border-radius: 4px; background: var(--bg-sunken); color: var(--text); overflow-wrap: anywhere; }
.scanner-identity { display: flex; align-items: center; gap: 0.4rem; margin-top: 0.5rem; font-weight: 600; overflow-wrap: anywhere; }
.head-extra { margin-top: 0.35rem; gap: 0.25rem 1rem; }
.unsaved-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--warning); margin-left: 0.35rem; vertical-align: middle; }
.tabs button { display: inline-flex; align-items: center; gap: 0.35rem; }
.steps-list { list-style: none; margin: 0 0 0.75rem; padding: 0; display: flex; flex-direction: column; gap: 0.75rem; }
.steps-list li { display: flex; gap: 0.65rem; align-items: flex-start; }
.step-mark {
  width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; flex-shrink: 0;
  background: var(--bg-sunken); color: var(--text-muted); font-weight: 700; font-size: 0.85rem;
}
.steps-list li.done .step-mark { background: var(--success-soft); color: var(--success); }
.tips { margin: 0.5rem 0 0; padding-left: 1.1rem; display: flex; flex-direction: column; gap: 0.3rem; }
details summary { cursor: pointer; }
/* opened from a "Troubleshooting" link: not under the sticky top bar */
[data-testid='scanner-tips'] { scroll-margin-top: calc(var(--top-h) + 0.75rem); }
/* scanner controls that cannot be used right now (not connected, busy) */
.page :deep(.pill-toggle button:disabled) { opacity: 0.55; cursor: not-allowed; }
</style>
