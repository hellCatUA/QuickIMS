<script setup>
// Status/location/hand-over changes for scanned items: Install, RMA, Ship, Check out, Check in…
// Setup: where to (if asked), who receives (check out), batch questions (e.g. parcel tracking
// number). Then scan items one after another. After a change is applied the item's label can print by itself
// (the workflow's "Print label after the change", design F4): Automatically on this device's label printer - with the
// workflow's template, else Automatic, so an item that became RMA prints the RMA label - or Ask (the print dialog).
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import StatusChip from '@/components/StatusChip.vue'
import { get, net } from '@/lib/api'
import { lookupCode, resolveOne } from '@/lib/lookup'
import { printLabels, printsDirectly, toastPrintError } from '@/lib/printing'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { devicePrinter, find } from '@/lib/store'
import { detectTracking } from '@/lib/tracking'
import { feedback, toast } from '@/lib/ui'
import OpLog from './OpLog.vue'
import PromptFields from './PromptFields.vue'
import { applyPrompts, defaultsFor, missingRequired, outcomeSound, recentPeople, rememberPerson, targetKey, useOpLog } from './common'

const props = defineProps({ wf: { type: Object, required: true } })
const route = useRoute()
const o = computed(() => props.wf.options)
const step = ref('setup')
const location = ref(null)
const pickLoc = ref(false)
const assignee = ref('')
const dueDate = ref('')
const note = ref('')
const batch = ref(defaultsFor(o.value.prompts.filter((p) => p.scope === 'batch')))
const pending = ref(null) // {ref, label, key} waiting for item questions
const itemValues = ref({})
const manual = ref('')
const message = ref('')
const printFor = ref(null)
// The run's session (design F5): an item changed in this run is not sent again; Change starts a new run.
const { rows, run, stateOf, counts, repeatOf, clearRun } = useOpLog()

const batchPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'batch'))
const itemPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'item'))
const askLocation = computed(() => o.value.location.mode === 'ask')
const targetStatus = computed(() => find.status(o.value.status_id))
const people = recentPeople()

onMounted(async () => {
  if (o.value.location.mode === 'fixed' && o.value.location.location_id) {
    try {
      const l = await get(`/api/locations/${o.value.location.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      location.value = { id: o.value.location.location_id, name: 'Fixed location' }
    }
  }
  if (route.query.location_id && askLocation.value) {
    try {
      const l = await get(`/api/locations/${route.query.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      /* ignore */
    }
  }
  if (o.value.due_days) dueDate.value = new Date(Date.now() + o.value.due_days * 86400000).toISOString().slice(0, 10)
})

function start() {
  if (askLocation.value && !location.value) return toast('Scan or choose the location first', 'err')
  if (o.value.assignee === 'set' && !assignee.value.trim()) return toast('Enter who receives the items', 'err')
  if (o.value.note === 'required' && !note.value.trim()) return toast('Add a note', 'err')
  const missing = missingRequired(batchPrompts.value, batch.value)
  if (missing.length) return toast(`Fill in: ${missing.join(', ')}`, 'err')
  if (assignee.value.trim()) rememberPerson(assignee.value.trim())
  step.value = 'scan'
}
function change() {
  clearRun()
  message.value = ''
  step.value = 'setup'
}

async function onScanned({ value, source = 'manual' }) {
  message.value = ''
  if (step.value === 'setup') {
    const res = await lookupCode(value).catch(() => null)
    const loc = res?.matches.find((m) => m.entity_type === 'location')
    if (loc && askLocation.value) {
      location.value = { id: loc.id, name: loc.location.name, path: loc.location.full_path }
      return feedback.ok()
    }
    if (askLocation.value && !location.value && res?.offline && !res.matches.length && !detectTracking(value).length) {
      location.value = { code: value, name: value, path: `${value} (offline)` }
      return feedback.warn()
    }
    const p = batchPrompts.value.find((x) => x.type === 'code' && !batch.value[x.key]) || batchPrompts.value.find((x) => x.target === 'identifier')
    if (p) {
      batch.value = { ...batch.value, [p.key]: value }
      return feedback.ok()
    }
    return feedback.warn()
  }
  // scanning a parcel label during the scan step updates the batch tracking number
  const t = detectTracking(value).find((x) => x.strength === 'strong')
  const trackingPrompt = batchPrompts.value.find((x) => x.target === 'identifier' && (x.identifier_kind || 'tracking') === 'tracking')
  const { hit, error, res } = await resolveOne(value, ['item', 'location'])
  if (!hit && t && trackingPrompt) {
    batch.value = { ...batch.value, [trackingPrompt.key]: value }
    feedback.ok()
    return (message.value = `Tracking number set: ${t.tracking_number}`)
  }
  if (hit?.entity_type === 'location' && askLocation.value) {
    location.value = { id: hit.id, name: hit.location.name, path: hit.location.full_path }
    feedback.ok()
    return (message.value = `Location changed to ${hit.location.full_path}`)
  }
  if (error) {
    feedback.error()
    return (message.value = error)
  }
  // unknown here (maybe offline / not yet synced): send by code, the server resolves it
  const ref_ = hit?.entity_type === 'item' ? { type: 'item', id: hit.id } : { code: value }
  const label = hit?.item ? `${hit.item.name}` : value
  if (!hit && !res?.offline) {
    feedback.error()
    return (message.value = `${value} is not an item in QuickIMS`)
  }
  // the same item again in this run (offline and not known here: the same code): not sent again
  const key = targetKey(hit, value)
  const again = repeatOf(key)
  if (again) {
    doubleScan('workflows', source, outcomeSound(again.state))
    return (message.value = `Already done in this run: ${hit?.item ? `${hit.item.name} (${hit.item.code})` : value}`)
  }
  if (itemPrompts.value.length) {
    pending.value = { ref: ref_, label, key }
    itemValues.value = defaultsFor(itemPrompts.value)
    return feedback.read(source)
  }
  submit(ref_, label, {}, key)
}
let off = null
onMounted(() => (off = onScan(onScanned)))
onBeforeUnmount(() => off?.())

function submit(ref_, label, itemAnswers, key = '') {
  const payload = {
    workflow_id: props.wf.id, target: ref_, status_id: o.value.status_id || null,
    location_mode: o.value.location.mode === 'clear' ? 'clear' : o.value.location.mode === 'keep' ? 'keep' : 'set',
    location: location.value ? (location.value.id ? { id: location.value.id } : { code: location.value.code }) : null, note: note.value || null,
  }
  if (o.value.assignee === 'set') payload.assignee = { mode: 'set', name: assignee.value.trim(), due_at: dueDate.value ? `${dueDate.value}T17:00:00` : null }
  if (o.value.assignee === 'clear') payload.assignee = { mode: 'clear' }
  applyPrompts(batchPrompts.value, batch.value, payload)
  applyPrompts(itemPrompts.value, itemAnswers, payload)
  const sub = [targetStatus.value?.name, location.value && payload.location_mode === 'set' ? `→ ${location.value.name}` : '', payload.assignee?.name ? `→ ${payload.assignee.name}` : ''].filter(Boolean).join(' ')
  run('transition', payload, label, sub, { keys: key ? [key] : [] }).then(printAfter)
}
/** The label after a change (the workflow's print option): printed on this device's printer, or the print dialog. A change
 * waiting in the queue prints nothing now; its row gets the print button once it is applied. */
function printAfter(row) {
  const p = o.value.print || {}
  if (!p.mode || p.mode === 'none') return
  if (row.status === 'queued') return toast('The label can be printed once the change is sent')
  const item = row.status === 'applied' ? row.result?.item : null
  if (!item) return
  const printer = devicePrinter()
  if (p.mode === 'auto' && printsDirectly(printer) && net.online) {
    printLabels({ printer, targets: [{ type: 'item', id: item.id }], template_id: p.template_id || null, copies: p.copies || 1 })
      .catch((e) => toastPrintError(e, 'Label not printed'))
  } else printFor.value = item // Ask, or no printer that prints by itself here
}
function confirmItem() {
  const missing = missingRequired(itemPrompts.value, itemValues.value)
  if (missing.length) return toast(`Fill in: ${missing.join(', ')}`, 'err')
  const p = pending.value
  pending.value = null
  submit(p.ref, p.label, itemValues.value, p.key)
}
// v: the field's text; source: where a scan came from ('keyboard', 'camera', 'serial'), none for Enter (typed)
function typed(v, source = 'manual') {
  if (v.trim()) onScanned({ value: v.trim(), source })
  manual.value = ''
}
</script>

<template>
  <div>
    <div v-if="step === 'setup'" class="card">
      <p v-if="targetStatus" class="small">Scanned items get the status <StatusChip :status="targetStatus" />
        <template v-if="o.location.mode === 'clear'"> and leave their location</template>.</p>
      <div v-if="askLocation || o.location.mode === 'fixed'" class="field">
        <label>{{ o.location.mode === 'fixed' ? 'Location' : 'Where (scan the site / shelf label or choose)' }}</label>
        <button class="btn" type="button" style="justify-content: flex-start" :disabled="o.location.mode === 'fixed'" @click="pickLoc = true">
          <Icon name="map-marker" size="sm" /> {{ location?.path || location?.name || 'Choose…' }}
        </button>
      </div>
      <template v-if="o.assignee === 'set'">
        <div class="form-grid two">
          <div class="field required"><label>Hand to</label><input v-model="assignee" list="qims-people" autofocus /></div>
          <div class="field"><label>Return by</label><input v-model="dueDate" type="date" /></div>
        </div>
        <datalist id="qims-people"><option v-for="p in people" :key="p" :value="p" /></datalist>
      </template>
      <PromptFields v-if="batchPrompts.length" v-model="batch" :prompts="batchPrompts" />
      <div v-if="o.note !== 'none'" class="field" :class="{ required: o.note === 'required' }"><label>Note</label><input v-model="note" /></div>
      <button class="btn primary large block" type="button" @click="start">Start scanning items</button>
    </div>

    <template v-else>
      <div class="card">
        <div class="row wrap small mb">
          <StatusChip v-if="targetStatus" :status="targetStatus" />
          <span v-if="location && o.location.mode !== 'keep'" class="chip"><Icon name="map-marker" size="sm" /> {{ location.path || location.name }}</span>
          <span v-if="assignee" class="chip"><Icon name="account" size="sm" /> {{ assignee }}</span>
          <span v-for="p in batchPrompts.filter((x) => batch[x.key])" :key="p.key" class="chip">{{ p.label }}: {{ batch[p.key] }}</span>
          <button class="btn ghost small" type="button" @click="change">Change</button>
        </div>
        <div class="field mb0">
          <ScanField v-model="manual" placeholder="Scan items (QuickIMS label or serial number)" @scan="typed" @enter="typed" />
        </div>
        <div v-if="message" class="notice warn small mt">{{ message }}</div>
      </div>
      <OpLog :rows="rows" :state-of="stateOf" :counts="counts" @print="printFor = $event" />
    </template>

    <Modal v-if="pending" :title="pending.label" @close="pending = null">
      <PromptFields v-model="itemValues" :prompts="itemPrompts" />
      <template #footer>
        <button class="btn" type="button" @click="pending = null">Skip item</button>
        <button class="btn primary" type="button" @click="confirmItem">Save</button>
      </template>
    </Modal>
    <LocationPicker v-if="pickLoc" @pick="location = $event; pickLoc = false" @close="pickLoc = false" />
    <PrintDialog v-if="printFor" :targets="[{ type: 'item', id: printFor.id }]"
      :default-template="o.print?.template_id ?? null" :default-copies="o.print?.copies || 1" @close="printFor = null" />
  </div>
</template>
