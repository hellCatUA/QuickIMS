<script setup>
// Scanning tab of the scanner settings page: trigger mode, reading, timing and stand settings,
// single code centering, and triggering a scan from QuickIMS. Every change is a draft
// (scannerPage.js) until "Save to scanner". The User Guide describes no way to read the trigger
// mode back (its query list only names a '>' query without an example, p. 240), so QuickIMS shows
// the mode it set last - and what the scanner reports when the Lab found that the '>' query works.
import { computed, onMounted, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import SettingControl from './SettingControl.vue'
import ScannerRestoreNotice from './ScannerRestoreNotice.vue'
import ScannerSaveBar from './ScannerSaveBar.vue'
import { ACTIONS, BY_KEY, TRIGGER_MODES, hw, keysIn, readTriggerMode, runAction, trigger } from '@/lib/scanner/honeywell'
import { toast, toastError } from '@/lib/ui'
import { CENTERING_BOUNDS, STATUS_TEXT, centeringOnScanner, ensureRead, pageScans, problemsOf, useDraft, useScannerKeys, visibleText } from './scannerPage'

const SCANNING_KEYS = keysIn('scanning')
const GROUPS = [
  { title: 'Reading', icon: 'barcode-scan', keys: ['SCNLED', 'SCNAIM', 'DECLDI', 'DECWIN'] },
  { title: 'Timing', icon: 'timer-outline', keys: ['DLYGRD', 'DLYRRD', 'DLY2RR', 'TRGSTO', 'TRGPTO'] },
  { title: 'Stand and hands-free', icon: 'motion-sensor', keys: ['TRGSSW', 'TRGPCK'] },
]

const d = useDraft('scanning')
useScannerKeys([...SCANNING_KEYS, ...CENTERING_BOUNDS])
const working = ref(false)

const ready = computed(() => hw.status === 'ready')
const editable = computed(() => ready.value && !d.busy && !working.value)
const canSend = computed(() => ready.value && !hw.busy && !d.busy && !working.value)
const notReady = computed(
  () =>
    ({
      disconnected: 'Connect the scanner (above) to read and change these settings.',
      checking: 'Checking the connection to the scanner…',
      'no-reply': 'The scanner does not answer commands, so these settings cannot be read or changed. See the Connection tab.',
      error: 'The connection to the scanner has a problem. See the Connection tab.',
    })[hw.status] || '',
)
const setting = (key) => (hw.unsupported[key] ? { ...BY_KEY[key], help: 'This scanner does not know this setting (it answered ENQ).' } : BY_KEY[key])
const off = (key) => !editable.value || !!hw.unsupported[key]

// ---- trigger mode ---------------------------------------------------------------------------------
const selectedMode = computed(() => d.values.TRIGGER_MODE || null)
function pickMode(id) {
  if (selectedMode.value === id) d.clear(['TRIGGER_MODE'])
  else d.put('TRIGGER_MODE', id)
}
// Read only on a scanner where the Lab test "Trigger mode query" found that the '>' query reports the mode and
// commands work afterwards (the guide gives no example, p. 240).
const canQuery = computed(() => !!hw.caps.triggerQuery?.mode && hw.caps.triggerQuery.after === 'ack')
const reported = ref(null) // { mode, at } read in this session
const querying = ref(false)
async function readMode({ quiet = false } = {}) {
  if (!canQuery.value || hw.status !== 'ready' || querying.value) return
  querying.value = true
  try {
    const r = await readTriggerMode()
    reported.value = r.mode ? { mode: r.mode, at: Date.now() } : null
    if (!quiet && !r.mode) toast(`The scanner did not report its trigger mode (${r.status})`, 'warn')
    if (r.after !== 'ack') toast(`After the ">" query the scanner answered another command with ${r.after}. Unplug it and plug it in again.`, 'err')
  } catch (e) {
    toastError(e)
  } finally {
    querying.value = false
  }
}
onMounted(() => readMode({ quiet: true }))
watch(
  () => hw.status,
  (s) => {
    reported.value = null
    if (s === 'ready') readMode({ quiet: true })
  },
)

// ---- single code centering (DECWIN1 + window 49-51 %, User Guide p. 97) ---------------------------
const centering = computed(() => {
  if ('CENTERING' in d.values) return d.values.CENTERING
  if (d.get('DECWIN') === '0') return '0'
  return centeringOnScanner()
})
function setCentering(on) {
  const v = on ? '1' : '0'
  if (v === centeringOnScanner()) d.clear(['CENTERING', 'DECWIN'])
  else {
    d.put('CENTERING', v)
    d.set('DECWIN', v)
  }
}
function setValue(key, v) {
  if (key === 'DECWIN') d.clear(['CENTERING']) // the window itself, with the bounds the scanner has
  d.set(key, v)
}

// ---- trigger a scan now ----------------------------------------------------------------------------
const lastScan = computed(() => pageScans[0] || null)
// A raw trigger needs no reply, so it is offered even when the scanner does not answer commands.
const canTrigger = computed(() => ['ready', 'no-reply'].includes(hw.status))
async function triggerScan(on) {
  const sent = await trigger(on)
  if (!sent) toast('Could not send the trigger command to the scanner', 'err')
  else if (on) toast('Scan started - aim the scanner at a code')
}

// ---- save / discard --------------------------------------------------------------------------------
async function save() {
  const ch = { ...d.changes }
  const mode = ch.TRIGGER_MODE
  const cent = ch.CENTERING
  delete ch.TRIGGER_MODE
  delete ch.CENTERING
  if (cent !== undefined) delete ch.DECWIN // part of the centering command
  const problems = []
  working.value = true
  try {
    if (Object.keys(ch).length || d.testing) {
      const bad = problemsOf(await d.saveChanges(ch))
      if (bad) problems.push(bad)
    }
    if (cent !== undefined) {
      const r = await runAction(cent === '1' ? ACTIONS.centeringOn.body : ACTIONS.centeringOff.body)
      if (r.status === 'ack') {
        await ensureRead(['DECWIN', ...CENTERING_BOUNDS], { force: true })
        d.clear(['CENTERING', 'DECWIN'])
      } else problems.push(`Single code centering: ${STATUS_TEXT[r.status] || r.status}`)
    }
    if (mode) {
      const r = await runAction(mode)
      if (r.status === 'ack') {
        d.clear(['TRIGGER_MODE'])
        reported.value = null
        readMode({ quiet: true })
      } else problems.push(`Trigger mode: ${STATUS_TEXT[r.status] || r.status}`)
    }
    if (problems.length) toast(`Not saved - ${problems.join(', ')}`, 'err')
    else toast('Saved to the scanner', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}
async function discard() {
  const r = await d.discard()
  if (r.status !== 'ack') toast(`Could not put the scanner's previous values back - ${problemsOf(r) || r.status}`, 'err')
}
</script>

<template>
  <div>
    <div v-if="notReady" class="notice info"><Icon name="information-outline" size="sm" /><span>{{ notReady }}</span></div>
    <ScannerRestoreNotice :keys="['TRGSSW']" />

    <section class="card">
      <div class="card-head">
        <Icon name="gesture-tap-button" /><h2>Trigger mode</h2>
        <button v-if="canQuery" class="btn small ghost" type="button" data-testid="trigger-mode-read" :disabled="!editable || querying" @click="readMode()">
          <Icon name="refresh" size="sm" :class="{ spin: querying }" /> Ask the scanner
        </button>
      </div>
      <p class="small muted" data-testid="trigger-mode-help">
        How the scanner starts reading. QuickIMS can trigger the scanner in either manual trigger mode (User Guide p. 242). The User
        Guide describes no way to read the trigger mode back (its query list only names a "&gt;" query, "What is the PAP sub command",
        without an example - p. 240), so QuickIMS shows the mode it set last<template v-if="canQuery">, and what the scanner reports
        (the Lab found that the "&gt;" query works on this scanner)</template>. A new choice is sent when you press Save to scanner.
      </p>
      <div class="tiles mode-tiles" role="group" aria-label="Trigger mode">
        <button
          v-for="m in TRIGGER_MODES"
          :key="m.id"
          type="button"
          class="tile mode-tile"
          :class="{ on: selectedMode === m.id }"
          :data-testid="`trigger-mode-${m.id}`"
          :aria-pressed="selectedMode === m.id"
          :disabled="!editable"
          @click="pickMode(m.id)"
        >
          <span class="tile-title">{{ m.label }}<template v-if="m.default"> *</template></span>
          <span class="tile-sub">{{ m.help }}</span>
          <span class="row wrap" style="gap: 0.3rem">
            <span v-if="selectedMode === m.id" class="chip info tiny">Selected - not saved</span>
            <span v-if="reported?.mode === m.id" class="chip ok tiny" data-testid="trigger-mode-reported">Reported by the scanner</span>
            <span v-if="hw.lastTriggerMode === m.id" class="chip ok tiny">Last set by QuickIMS</span>
            <span v-if="m.serialTrigger" class="chip tiny">QuickIMS can trigger</span>
          </span>
        </button>
      </div>
      <p class="tiny muted mb0" style="margin-top: 0.5rem" data-testid="trigger-mode-instand">
        With the in-stand sensor on (the factory default, p. 89), choosing a streaming mode and then a manual mode makes the scanner
        stream while it is in the stand and use the manual trigger out of it (p. 91). "Last set by QuickIMS" shows only the last mode sent.
      </p>
      <p class="tiny muted mb0" style="margin-top: 0.35rem">* Factory default. User Guide p. 82, 85, 91.</p>
    </section>

    <section class="card">
      <div class="card-head"><Icon name="play-circle" /><h2>Trigger a scan from QuickIMS</h2></div>
      <p class="small muted">
        Starts a scan as if the trigger was pulled (works in the manual trigger modes). It stops after a read or after the read time-out below.
      </p>
      <div class="btn-row">
        <button class="btn primary small" type="button" data-testid="scanning-trigger" :disabled="!canTrigger" @click="triggerScan(true)">
          <Icon name="play-circle" size="sm" /> Trigger a scan now
        </button>
        <button class="btn small" type="button" data-testid="scanning-stop" :disabled="!canTrigger" @click="triggerScan(false)">
          <Icon name="stop-circle" size="sm" /> Stop
        </button>
        <span v-if="lastScan" class="small" data-testid="scanning-last-scan">
          Last scan: <span class="mono" style="overflow-wrap: anywhere">{{ visibleText(lastScan.value) }}</span>
        </span>
      </div>
    </section>

    <section v-for="g in GROUPS" :key="g.title" class="card">
      <div class="card-head"><Icon :name="g.icon" /><h2>{{ g.title }}</h2></div>
      <div class="form-grid two">
        <SettingControl
          v-for="key in g.keys"
          :key="key"
          :setting="setting(key)"
          :model-value="d.get(key)"
          :disabled="off(key)"
          @update:model-value="(v) => setValue(key, v)"
        />
        <div v-if="g.title === 'Reading'" class="field">
          <label class="check">
            <input
              type="checkbox"
              data-testid="setting-centering"
              :checked="centering === '1'"
              :indeterminate.prop="centering === null"
              :disabled="off('DECWIN')"
              @change="setCentering($event.target.checked)"
            />
            Single code centering
            <span v-if="centering === null" class="muted tiny">(not read yet)</span>
          </label>
          <span class="help">
            Reads only the code right under the center of the aimer - useful where many codes are close together, e.g. on a sheet of labels.
            Sets the centering window to 49-51 % (User Guide p. 97); off turns the centering window off.
          </span>
        </div>
      </div>
    </section>

    <ScannerSaveBar :draft="d" :keys="SCANNING_KEYS" prefix="scanning" :disabled="!canSend" @save="save" @discard="discard" />
  </div>
</template>

<style scoped>
.mode-tiles { grid-template-columns: repeat(auto-fill, minmax(min(100%, 190px), 1fr)); }
.mode-tile { min-height: 0; justify-content: flex-start; }
.mode-tile.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent), var(--shadow); background: var(--accent-soft); }
.mode-tile:disabled { cursor: not-allowed; opacity: 0.6; }
</style>
