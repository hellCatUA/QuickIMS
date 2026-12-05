<script setup>
// Codes tab of the scanner settings page: which symbologies the scanner reads (draft, saved with
// "Save to scanner") and data format actions (prefix / suffix), which are sent right away after a
// confirmation because they clear other prefixes or suffixes.
import { computed, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import SettingControl from './SettingControl.vue'
import ScannerSaveBar from './ScannerSaveBar.vue'
import { ACTIONS, BY_KEY, CODE_PRESETS, hw, keysIn, runAction } from '@/lib/scanner/honeywell'
import { confirmDialog, fmtDate, toast, toastError } from '@/lib/ui'
import { STATUS_TEXT, problemsOf, useDraft, useScannerKeys } from './scannerPage'

const CODES_KEYS = keysIn('codes')
const SYMBOLOGIES = ['QRCENA', 'IDMENA', 'PDFENA', 'AZTENA', 'MAXENA', 'MPDENA', 'COMENA', 'DOTENA']
const SPECIAL = ['QRCWEB', 'DPMENA', 'POSTAL', 'RMVFNC']

const d = useDraft('codes')
useScannerKeys(CODES_KEYS)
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

function carrierPreset() {
  const want = CODE_PRESETS.carrier.settings
  d.setMany(want)
  const changed = Object.keys(want).some((k) => k in d.changes)
  if (changed) toast('MaxiCode and PDF417 are on in the draft - press Save to scanner', 'ok')
  else toast('MaxiCode and PDF417 are already on')
}

// ---- data format actions (sent right away) --------------------------------------------------------
const DATA_ACTIONS = [
  {
    id: 'addCrSuffix', testid: 'data-add-cr', icon: 'keyboard-variant', button: 'Add CR suffix',
    title: 'Add a CR after every scan?',
    message: 'QuickIMS uses the CR to know exactly where a scan ends. This clears every other suffix programmed on the scanner and is saved on the scanner (VSUFCR, User Guide p. 125).',
    confirm: 'Add CR suffix',
  },
  {
    id: 'clearSuffixes', testid: 'data-clear-suffix', icon: 'content-cut', button: 'Remove all suffixes', danger: true,
    title: 'Remove all suffixes?',
    message: 'Without a suffix QuickIMS can only end a scan after a short pause (see "End a scan without CR after (ms)" on the Connection tab), which is slower and can split or join codes. To go back, use "Add CR suffix". Saved on the scanner (SUFCA2, User Guide p. 126).',
    confirm: 'Remove suffixes',
  },
  {
    id: 'aimIdOn', testid: 'data-aim-on', icon: 'identifier', button: 'AIM ID prefix on',
    title: 'Send the AIM ID before every scan?',
    message: 'The AIM ID (for example ]C1, ]d2, ]Q3) tells QuickIMS the symbology, which helps to recognize GS1 data. QuickIMS removes it from the scanned text. This clears every other prefix programmed on the scanner and is saved on the scanner (User Guide p. 124).',
    confirm: 'Turn on',
  },
  {
    id: 'clearPrefixes', testid: 'data-aim-off', icon: 'close-circle', button: 'AIM ID prefix off',
    title: 'Remove all prefixes?',
    message: 'Turns the AIM ID off by removing every prefix programmed on the scanner. Saved on the scanner (PRECA2, User Guide p. 125).',
    confirm: 'Remove prefixes',
  },
]
const results = reactive({}) // action id -> { status, at }

async function runDataAction(a) {
  if (!(await confirmDialog(a.title, a.message, { confirmText: a.confirm, danger: !!a.danger }))) return
  working.value = true
  try {
    const r = await runAction(ACTIONS[a.id].body)
    results[a.id] = { status: r.status, at: new Date().toISOString() }
    if (r.status === 'ack') toast(`${ACTIONS[a.id].label}: done`, 'ok')
    else toast(`${ACTIONS[a.id].label}: ${STATUS_TEXT[r.status] || r.status}`, 'err')
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

// ---- save / discard --------------------------------------------------------------------------------
async function save() {
  working.value = true
  try {
    const bad = problemsOf(await d.save())
    if (bad) toast(`Not saved - ${bad}`, 'err')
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

    <section class="card">
      <div class="card-head">
        <Icon name="qrcode" />
        <h2>Symbologies</h2>
        <button class="btn small" type="button" data-testid="codes-carrier" :disabled="!editable" :title="CODE_PRESETS.carrier.help" @click="carrierPreset">
          <Icon name="truck-delivery" size="sm" /> Carrier labels preset
        </button>
      </div>
      <p class="small muted">Which 2D codes the scanner reads. {{ CODE_PRESETS.carrier.help }} Common 1D barcodes are on by default.</p>
      <div class="form-grid three">
        <SettingControl v-for="key in SYMBOLOGIES" :key="key" :setting="setting(key)" :model-value="d.get(key)" :disabled="off(key)" @update:model-value="(v) => d.set(key, v)" />
      </div>
    </section>

    <section class="card">
      <div class="card-head"><Icon name="tune" /><h2>Special codes and data</h2></div>
      <div class="form-grid two">
        <SettingControl v-for="key in SPECIAL" :key="key" :setting="setting(key)" :model-value="d.get(key)" :disabled="off(key)" @update:model-value="(v) => d.set(key, v)" />
      </div>
    </section>

    <section class="card">
      <div class="card-head"><Icon name="text-box" /><h2>Data format</h2></div>
      <p class="small muted" data-testid="codes-data-format-help">
        These commands change the scanner's prefix or suffix and are sent right away (after you confirm). QuickIMS does not read the
        prefix or suffix back (the User Guide shows no example for it), so the result of the last command is shown.
      </p>
      <div class="action-list">
        <div v-for="a in DATA_ACTIONS" :key="a.id" class="action-row">
          <button class="btn small" :class="{ danger: a.danger }" type="button" :data-testid="a.testid" :disabled="!canSend" @click="runDataAction(a)">
            <Icon :name="a.icon" size="sm" /> {{ a.button }}
          </button>
          <span class="small muted" style="flex: 1 1 12rem; min-width: 0">{{ ACTIONS[a.id].help || ACTIONS[a.id].label }}</span>
          <span v-if="results[a.id]" class="chip tiny" :class="results[a.id].status === 'ack' ? 'ok' : 'err'" :data-testid="`${a.testid}-result`">
            {{ results[a.id].status === 'ack' ? 'Done' : STATUS_TEXT[results[a.id].status] || results[a.id].status }} · {{ fmtDate(results[a.id].at) }}
          </span>
        </div>
      </div>
    </section>

    <ScannerSaveBar :draft="d" :keys="CODES_KEYS" prefix="codes" :disabled="!canSend" @save="save" @discard="discard" />
  </div>
</template>

<style scoped>
.action-list { display: flex; flex-direction: column; gap: 0.6rem; }
.action-row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
.action-row .btn { min-width: 11.5rem; justify-content: flex-start; }
</style>
