<script setup>
// Settings that belong to this device/browser: scanners, camera, sounds, default printer.
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import SerialProblem from '@/components/SerialProblem.vue'
import ScannerRestoreNotice from '@/components/scanner/ScannerRestoreNotice.vue'
import { post } from '@/lib/api'
import { codeIndex, refreshIndex } from '@/lib/offline/codeindex'
import { onScan, scanLog } from '@/lib/scanner/bus'
import { hw } from '@/lib/scanner/honeywell'
import { choosePort, connectSerial, disconnectSerial, forgetSerial, serial, serialAllowedHere, serialUnavailable, wrongPortHint } from '@/lib/scanner/serial'
import { ALL_FORMATS, resetScanSettings, scanSettings } from '@/lib/scanner/settings'
import { device, saveDevice, store } from '@/lib/store'
import { writeLocalJSON } from '@/lib/storage'
import { detectTracking } from '@/lib/tracking'
import { DOUBLE_PLACES, DOUBLE_TONES, DOUBLE_VOLUMES, applyTheme, feedback, feedbackSettings, fmtDate, playDoubleTone, testComputerSound, theme, toast, toastError } from '@/lib/ui'

const fb = reactive(feedbackSettings())
watch(fb, (v) => writeLocalJSON('qims.feedback', v), { deep: true })
const pw = reactive({ current: '', next: '' })
const serialOk = computed(() => serial.supported && serialAllowedHere())
const unavailable = computed(() => serialUnavailable())
async function forgetPort() {
  const r = await forgetSerial()
  if (r.forgotten) toast('QuickIMS forgot this port. Press Connect to pick the scanner again.', 'ok')
  else if (r.port) toast('The port is closed, but this browser cannot forget it: remove it in the site settings (the icon left of the address).', 'warn')
}
// State of the Honeywell layer on top of the serial port (lib/scanner/honeywell).
const COM_STATUS = { disconnected: 'Not connected', checking: 'Checking…', ready: 'Ready', 'no-reply': 'Connected — no replies to commands', error: 'Error' }
const comStatus = computed(() => (serial.connected ? COM_STATUS[hw.status] || hw.status : 'Not connected'))
const comChip = computed(() => (!serial.connected ? '' : { ready: 'ok', checking: 'info', 'no-reply': 'warn', error: 'err' }[hw.status] || ''))
const comIdentity = computed(() => {
  const id = hw.identity
  return id ? [id.model, id.serialNumber && `S/N ${id.serialNumber}`, id.firmware].filter(Boolean).join(' · ') : ''
})

// Show raw scans here instead of opening the scan page. The read sound knows the source: a code the COM scanner read
// itself is confirmed by its own beep in the scanner modes, any other by the computer.
let off = null
onMounted(() => (off = onScan(({ source }) => feedback.read(source), { allowRepeat: true })))
onBeforeUnmount(() => off?.())

function visible(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x1f]/g, (c) => ({ '\x1d': '⟨GS⟩', '\x1e': '⟨RS⟩', '\x04': '⟨EOT⟩', '\t': '⟨TAB⟩' })[c] || `⟨${c.charCodeAt(0)}⟩`)
}
function toggleFormat(f) {
  const set = new Set(scanSettings.cameraFormats)
  set.has(f) ? set.delete(f) : set.add(f)
  scanSettings.cameraFormats = ALL_FORMATS.filter((x) => set.has(x))
}
async function changePassword() {
  try {
    await post('/api/me/password', { current_password: pw.current, new_password: pw.next })
    toast('Password changed', 'ok')
    pw.current = pw.next = ''
  } catch (e) {
    toastError(e)
  }
}
const testSound = ref('ok')
// "Already scanned" (double scan): a chip chooses the sound and plays it; a volume plays the chosen sound at that volume.
// Previews play on this computer whatever Computer sounds says (lib/ui.js playDoubleTone()).
function chooseTone(id) {
  fb.double.tone = id
  playDoubleTone(id, fb.double.volume)
}
function chooseVolume(id) {
  fb.double.volume = id
  playDoubleTone(fb.double.tone, id)
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head"><h1>This device</h1></div>

    <div class="card">
      <h2>Appearance</h2>
      <div class="pill-toggle">
        <button v-for="m in ['auto', 'light', 'dark']" :key="m" type="button" :class="{ on: theme.mode === m }" @click="applyTheme(m)">{{ m }}</button>
      </div>
    </div>

    <div class="card">
      <h2>Printing</h2>
      <div class="form-grid two">
        <div class="field">
          <label>Default printer on this device</label>
          <select v-model="device.printerId" @change="saveDevice">
            <option :value="null">Server default</option>
            <option v-for="p in store.printers" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Barcode scanner (keyboard mode / HID)</h2>
      <p class="small muted">Honeywell and most scanners type like a keyboard. QuickIMS recognizes their fast typing anywhere on the page, also with a Ukrainian/Russian keyboard layout active.</p>
      <label class="check mb"><input v-model="scanSettings.wedge" type="checkbox" /> Listen for scanner input</label>
      <div class="form-grid two">
        <div class="field">
          <label>Scanner keyboard layout</label>
          <select v-model="scanSettings.wedgeLayout">
            <option value="auto">Auto (recommended)</option>
            <option value="us">Always US (scanner programmed for US layout)</option>
          </select>
        </div>
        <div class="field"><label>Minimum code length</label><input v-model.number="scanSettings.wedgeMinLength" type="number" min="1" max="20" /></div>
        <div class="field"><label>Max pause between keys (ms)</label><input v-model.number="scanSettings.wedgeMaxGapMs" type="number" min="10" max="200" /><span class="help">Raise it if long codes get split; lower it if your typing is mistaken for a scan.</span></div>
        <div class="field"><label>Ignore the same code again within (ms)</label><input v-model.number="scanSettings.wedgeDedupeMs" type="number" min="0" max="5000" /></div>
      </div>
    </div>

    <div class="card">
      <h2>Scanner over USB serial (COM port)</h2>
      <template v-if="serialOk">
        <p class="small muted">For a scanner set to "USB Serial / COM port emulation" (Honeywell: scan the "USB Serial" code, User Guide p. 12). Chrome or Edge on a computer; not inside the Nextcloud frame.
          In this mode QuickIMS can also change the scanner's sounds and settings and take photos with it.</p>
        <div class="row wrap">
          <span class="chip" :class="comChip" data-testid="device-scanner-status"><Icon name="serial-port" size="sm" /> {{ comStatus }}</span>
          <button v-if="!serial.connected" class="btn small" type="button" data-testid="device-scanner-connect" :disabled="serial.connecting" @click="connectSerial()">Connect…</button>
          <button v-else class="btn small" type="button" data-testid="device-scanner-disconnect" @click="disconnectSerial()">Disconnect</button>
          <RouterLink class="btn small primary" to="/me/scanner" data-testid="device-scanner-settings"><Icon name="tune" size="sm" /> Scanner settings</RouterLink>
        </div>
        <div class="row wrap port-actions">
          <!-- no await before choosePort(): the browser opens its port list only during the click -->
          <button class="btn ghost small" type="button" data-testid="device-scanner-choose-port" :disabled="serial.connecting" @click="choosePort()">
            <Icon name="swap-horizontal" size="sm" /> Choose another port…
          </button>
          <button v-if="serial.connected" class="btn ghost small" type="button" data-testid="device-scanner-forget-port" :disabled="serial.connecting" @click="forgetPort">
            <Icon name="close-circle" size="sm" /> Forget this port
          </button>
        </div>
        <div v-if="serial.connected" class="small" style="margin-top: 0.5rem; overflow-wrap: anywhere" data-testid="device-scanner-identity">
          Connected · {{ serial.info }}<template v-if="comIdentity"> · {{ comIdentity }}</template>
        </div>
        <div v-if="serial.connected && hw.status === 'no-reply'" class="notice warn small mt" data-testid="device-scanner-no-reply">
          <Icon name="alert" size="sm" />
          <div>
            Scans arrive, but the scanner does not answer commands. {{ wrongPortHint() }} Otherwise it is in another interface mode, or not a
            Honeywell scanner: Scanner settings explains the setup steps.
          </div>
        </div>
        <div v-if="serial.connected && hw.values.USBACK === '1'" class="notice warn small mt" data-testid="device-scanner-usback">
          <Icon name="alert-outline" size="sm" />
          <div>
            ACK/NAK mode is on: if scans stop or repeat, turn it off in
            <RouterLink :to="{ path: '/me/scanner', query: { tab: 'connection' } }">Scanner settings → Connection</RouterLink>.
          </div>
        </div>
        <!-- a test value the scanner did not confirm putting back (error-sound test, photo): as on the Scanner page -->
        <ScannerRestoreNotice v-if="serial.connected" class="small mt" data-testid="device-scanner-restore-notice" />
        <SerialProblem class="mt mb0" tips-link />
        <div v-if="serial.error && !serial.problem && !serial.connected" class="error small mt">{{ serial.error }}</div>
        <label class="check mt"><input v-model="scanSettings.serialAutoConnect" type="checkbox" /> Reconnect automatically</label>
      </template>
      <p v-else class="small muted" data-testid="device-scanner-unavailable">{{ unavailable?.text }} Keyboard mode works everywhere.</p>
    </div>

    <div class="card">
      <h2>Camera</h2>
      <div class="form-grid two">
        <div class="field"><label>Same code again only after it was out of view for (ms)</label><input v-model.number="scanSettings.cameraDedupeMs" type="number" min="200" max="10000" step="100" /></div>
        <div class="field" style="justify-content: flex-end"><label class="check"><input v-model="scanSettings.cameraConfirm1D" type="checkbox" /> Read 1D barcodes twice before accepting</label></div>
      </div>
      <div class="field">
        <label>Formats</label>
        <div class="row wrap">
          <label v-for="f in ALL_FORMATS" :key="f" class="check small"><input type="checkbox" :checked="scanSettings.cameraFormats.includes(f)" @change="toggleFormat(f)" /> {{ f }}</label>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Feedback</h2>
      <div class="form-grid two">
        <div class="field">
          <label for="device-feedback-sound">Computer sounds</label>
          <select id="device-feedback-sound" v-model="fb.sound" data-testid="device-feedback-sound"><option value="all">All</option><option value="errors">Errors only</option><option value="off">Off</option></select>
          <span v-if="serial.supported" class="help" data-testid="device-feedback-scanner-help">
            For this computer's speaker only. Beeps that QuickIMS plays on a USB Serial scanner are set in
            <RouterLink to="/me/scanner?tab=sounds">Scanner settings → Sounds → QuickIMS confirmation on the scanner</RouterLink>
            (0 beeps = none).
          </span>
        </div>
        <div class="field" style="justify-content: flex-end"><label class="check"><input v-model="fb.vibrate" type="checkbox" /> Vibrate (Android; not iPhone, not inside frames)</label></div>
      </div>
      <div class="double-block" data-testid="device-double">
        <h3>Already scanned (double scan)</h3>
        <p class="small muted">
          Plays when you scan something again in the same session: the same Quick scan batch or workflow run, the item form, the Free mode list.
          It plays with Computer sounds set to All or Errors only; Off silences it. The scanner's beeps for it are set in
          <RouterLink v-if="serial.supported" to="/me/scanner?tab=sounds">Scanner settings → Sounds</RouterLink><template v-else>Scanner settings → Sounds</template>.
        </p>
        <div class="form-grid two">
          <div class="field">
            <span class="label">Sound</span>
            <div class="tone-chips">
              <button
                v-for="t in DOUBLE_TONES"
                :key="t.id"
                type="button"
                class="tone-chip"
                :class="{ on: fb.double.tone === t.id }"
                :aria-pressed="fb.double.tone === t.id ? 'true' : 'false'"
                :data-testid="`double-tone-${t.id}`"
                @click="chooseTone(t.id)"
              >
                <Icon :name="fb.double.tone === t.id ? 'check' : 'play'" size="sm" /> {{ t.label }}
              </button>
            </div>
            <span class="label mt-label">Volume</span>
            <div class="pill-toggle" role="group" aria-label="Volume of the Already scanned sound">
              <button v-for="v in DOUBLE_VOLUMES" :key="v.id" type="button" :class="{ on: fb.double.volume === v.id }" :data-testid="`double-volume-${v.id}`" @click="chooseVolume(v.id)">{{ v.label }}</button>
            </div>
          </div>
          <div class="field">
            <span class="label">Play it in:</span>
            <label v-for="pl in DOUBLE_PLACES" :key="pl.id" class="check place"><input v-model="fb.double.where[pl.id]" type="checkbox" :data-testid="`double-where-${pl.id}`" /> {{ pl.label }}</label>
          </div>
        </div>
      </div>
      <div class="btn-row">
        <select v-model="testSound" style="width: auto" aria-label="Sound to test" data-testid="device-feedback-test-kind"><option value="ok">Success</option><option value="warn">Warning</option><option value="error">Error</option><option value="read">Read</option><option value="double">Already scanned</option></select>
        <button class="btn small" type="button" data-testid="device-feedback-test" @click="testComputerSound(testSound)"><Icon name="volume-high" size="sm" /> Test</button>
        <button class="btn small ghost" type="button" @click="resetScanSettings()">Reset scanner settings</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Scan test</h2><span class="muted small">Scan anything - nothing is saved</span></div>
      <div v-if="!scanLog.length" class="muted small">No scans yet.</div>
      <div v-for="(s, i) in scanLog.slice(0, 12)" :key="i" class="result-row">
        <span class="chip tiny">{{ s.source }}</span>
        <div class="grow" style="min-width: 0">
          <div class="mono small" style="overflow-wrap: anywhere">{{ visible(s.value) }}</div>
          <div class="tiny muted">{{ s.value.length }} chars<template v-if="s.format"> · {{ s.format }}</template> · {{ fmtDate(s.at) }}
            <template v-for="t in detectTracking(s.value).slice(0, 1)" :key="t.tracking_number"> · {{ t.carrier_name }} {{ t.tracking_number }}</template>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Offline data</h2>
      <p class="small">This device knows {{ codeIndex.items }} items and {{ codeIndex.locations }} locations for scanning without a connection.</p>
      <button class="btn small" type="button" @click="refreshIndex()"><Icon name="refresh" size="sm" /> Refresh now</button>
    </div>

    <div v-if="store.me?.is_local" class="card">
      <h2>Password</h2>
      <form @submit.prevent="changePassword">
        <div class="form-grid two">
          <div class="field"><label>Current password</label><input v-model="pw.current" type="password" autocomplete="current-password" /></div>
          <div class="field"><label>New password</label><input v-model="pw.next" type="password" autocomplete="new-password" /></div>
        </div>
        <button class="btn" type="submit" :disabled="!pw.current || pw.next.length < 8">Change password</button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.port-actions { margin-top: 0.35rem; gap: 0.25rem; }
.port-actions .btn { padding-left: 0.3rem; padding-right: 0.4rem; }
.double-block { border-top: 1px solid var(--border); margin: 0.25rem 0 1rem; padding-top: 0.75rem; }
.double-block h3 { margin: 0 0 0.25rem; }
.double-block p { margin: 0 0 0.75rem; }
.tone-chips { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.tone-chip {
  display: inline-flex; align-items: center; gap: 0.35rem; min-height: 44px; padding: 0.35rem 0.75rem;
  border: 1px solid var(--border-strong); border-radius: 999px; background: var(--bg-elev); color: var(--text);
  font: inherit; font-weight: 600; cursor: pointer;
}
.tone-chip.on { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.mt-label { display: block; margin-top: 0.75rem; }
.double-block .pill-toggle { align-self: flex-start; }
.double-block .pill-toggle button { min-height: 44px; }
.place { min-height: 36px; }
</style>
