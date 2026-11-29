<script setup>
// Receive: register new items.
// Setup: item type (pick, or scan the product's EAN), location, batch questions.
// Then for each item: scan its pre-printed QuickIMS label (optional), serial/MAC etc., Save.
// Scans go to the highlighted field; a pre-printed label or a known product code is recognised.
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import { get, net } from '@/lib/api'
import { lookupCode } from '@/lib/lookup'
import { printLabels, printsDirectly, toastPrintError } from '@/lib/printing'
import { onScan } from '@/lib/scanner/bus'
import { devicePrinter, find, itemFields, store } from '@/lib/store'
import { readLocal } from '@/lib/storage'
import { detectTracking } from '@/lib/tracking'
import { feedback, toast } from '@/lib/ui'
import OpLog from './OpLog.vue'
import PromptFields from './PromptFields.vue'
import { applyPrompts, defaultsFor, missingRequired, useOpLog } from './common'

const props = defineProps({ wf: { type: Object, required: true } })
const route = useRoute()
const o = computed(() => props.wf.options)
const step = ref('setup')
const typeId = ref(null)
const location = ref(null)
const pickLoc = ref(false)
const batch = ref(defaultsFor(o.value.prompts.filter((p) => p.scope === 'batch')))
const form = reactive({ code: '', name: '', quantity: 1, attributes: {}, prompts: {}, extra: [] })
const errors = ref({})
const message = ref('')
const printFor = ref(null)
const { rows, run, stateOf, counts } = useOpLog()

const types = computed(() => store.itemTypes.filter((t) => !t.is_archived && (!o.value.item_type_ids.length || o.value.item_type_ids.includes(t.id))))
const type = computed(() => find.type(typeId.value))
const batchPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'batch'))
const itemPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'item'))
const fields = computed(() => {
  const all = itemFields(typeId.value, null)
  return o.value.type_fields === 'none' ? [] : o.value.type_fields === 'required' ? all.filter((f) => f.required) : all
})
const needLocation = computed(() => o.value.location.mode === 'ask')

const lastTypeKey = `qims.receive.type.${props.wf.id}`
onMounted(async () => {
  const remembered = Number(readLocal(lastTypeKey))
  typeId.value = types.value.find((t) => t.id === remembered)?.id || types.value[0]?.id || null
  if (o.value.location.mode === 'fixed' && o.value.location.location_id) {
    try {
      const l = await get(`/api/locations/${o.value.location.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      location.value = { id: o.value.location.location_id, name: 'Fixed location' }
    }
  }
  if (route.query.location_id) {
    try {
      const l = await get(`/api/locations/${route.query.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      /* ignore */
    }
  }
})

// Which field receives the next scan (when no input has focus)
const armed = computed(() => {
  if (step.value === 'setup') {
    const p = batchPrompts.value.find((x) => x.type === 'code' && !batch.value[x.key])
    return p ? `p:${p.key}` : ''
  }
  if (o.value.code !== 'auto' && !form.code) return 'code'
  const f = fields.value.find((x) => x.type === 'code' && !form.attributes[x.key])
  if (f) return `f:${f.key}`
  const p = itemPrompts.value.find((x) => x.type === 'code' && !form.prompts[x.key])
  return p ? `p:${p.key}` : ''
})

async function onScanned({ value, source = 'manual' }) {
  message.value = ''
  let res = null
  try {
    res = await lookupCode(value)
  } catch {
    /* treat as unknown */
  }
  const matches = res?.matches || []
  const loc = matches.find((m) => m.entity_type === 'location')
  const prod = matches.find((m) => m.entity_type === 'item_type')
  if (loc && (step.value === 'setup' || matches.length === 1) && needLocation.value) {
    location.value = { id: loc.id, name: loc.location.name, path: loc.location.full_path }
    feedback.ok()
    return (message.value = `Location: ${loc.location.full_path}`)
  }
  if (step.value === 'setup' && needLocation.value && !location.value && !matches.length && res?.offline && !detectTracking(value).length) {
    location.value = { code: value, name: value, path: `${value} (offline)` }
    feedback.warn()
    return (message.value = 'Location not known on this device - it will be checked when the queue is sent')
  }
  if (prod && types.value.some((t) => t.id === prod.id)) {
    typeId.value = prod.id
    feedback.ok()
    return (message.value = `Type: ${find.type(prod.id)?.name}`)
  }
  if (step.value === 'setup') {
    const key = armed.value.startsWith('p:') ? armed.value.slice(2) : batchPrompts.value.find((p) => p.target === 'identifier')?.key
    if (key) {
      batch.value = { ...batch.value, [key]: value }
      return feedback.ok()
    }
    return feedback.warn()
  }
  if (res?.reserved_code) {
    form.code = res.internal_candidate
    return feedback.ok()
  }
  const existing = matches.find((m) => m.entity_type === 'item')
  if (existing) {
    feedback.error()
    return (message.value = `${value} already belongs to ${existing.item.name} (${existing.item.code})`)
  }
  const strongTracking = (res?.tracking || detectTracking(value)).find((t) => t.strength !== 'weak')
  if (strongTracking) {
    const p = [...itemPrompts.value, ...batchPrompts.value].find((x) => x.target === 'identifier' && (x.identifier_kind || 'tracking') === 'tracking')
    if (p) {
      if (p.scope === 'batch') batch.value = { ...batch.value, [p.key]: value }
      else form.prompts = { ...form.prompts, [p.key]: value }
      return feedback.ok()
    }
  }
  const a = armed.value
  if (a === 'code') form.code = value
  else if (a.startsWith('f:')) form.attributes = { ...form.attributes, [a.slice(2)]: value }
  else if (a.startsWith('p:')) form.prompts = { ...form.prompts, [a.slice(2)]: value }
  else form.extra.push({ kind: 'other', value })
  feedback.read(source)
}
let off = null
onMounted(() => (off = onScan(onScanned)))
onBeforeUnmount(() => off?.())

function start() {
  const missing = missingRequired(batchPrompts.value, batch.value)
  if (!typeId.value) return toast('Choose an item type', 'err')
  if (needLocation.value && !location.value && o.value.location.mode !== 'none') return toast('Scan or choose the location', 'err')
  if (missing.length) return toast(`Fill in: ${missing.join(', ')}`, 'err')
  try {
    localStorage.setItem(lastTypeKey, String(typeId.value))
  } catch {
    /* ignore */
  }
  step.value = 'items'
}

function resetItem() {
  Object.assign(form, { code: '', name: '', quantity: 1, attributes: {}, prompts: defaultsFor(itemPrompts.value), extra: [] })
  errors.value = {}
}

async function save() {
  const missingFields = fields.value.filter((f) => f.required && (form.attributes[f.key] === undefined || form.attributes[f.key] === '')).map((f) => f.label)
  const missing = [...missingFields, ...missingRequired(itemPrompts.value, form.prompts)]
  if (o.value.code === 'scan' && !form.code) missing.unshift('QuickIMS label')
  if (missing.length) {
    feedback.error()
    return toast(`Fill in: ${missing.join(', ')}`, 'err')
  }
  const payload = {
    workflow_id: props.wf.id, item_type_id: typeId.value, code: form.code || null, name: form.name || null,
    status_id: o.value.status_id, location: location.value ? (location.value.id ? { id: location.value.id } : { code: location.value.code }) : null,
    quantity: type.value?.tracking === 'bulk' ? Number(form.quantity) : null, attributes: { ...form.attributes },
    identifiers: form.extra.filter((x) => x.value), merge: o.value.merge_stock,
  }
  applyPrompts(batchPrompts.value, batch.value, payload)
  applyPrompts(itemPrompts.value, form.prompts, payload)
  const label = `${type.value?.name}${form.code ? ' ' + form.code : ''}`
  const sub = location.value ? `→ ${location.value.path || location.value.name}` : ''
  resetItem()
  const row = await run('receive', payload, label, sub)
  if (row.status === 'applied' && row.result?.item) {
    const printer = devicePrinter()
    if (o.value.print.mode === 'auto' && printsDirectly(printer) && net.online && !payload.code) {
      printLabels({ printer, targets: [{ type: 'item', id: row.result.item.id }], template_id: o.value.print.template_id, copies: o.value.print.copies || 1 })
        .catch((e) => toastPrintError(e, 'Label not printed'))
    } else if (o.value.print.mode === 'ask' || (o.value.print.mode === 'auto' && !printer && !payload.code)) {
      printFor.value = row.result.item
    }
  } else if (row.status === 'error') {
    message.value = row.error
  }
}
resetItem()
</script>

<template>
  <div>
    <div v-if="step === 'setup'" class="card">
      <div class="field">
        <label>Item type</label>
        <select v-model="typeId"><option v-for="t in types" :key="t.id" :value="t.id">{{ t.name }}</option></select>
        <span class="help">Tip: scan the product's barcode (EAN/UPC) to choose its type, if the type has that code.</span>
      </div>
      <div v-if="o.location.mode !== 'none'" class="field">
        <label>Put into</label>
        <div class="input-group">
          <button class="btn" type="button" style="flex: 1; justify-content: flex-start" :disabled="o.location.mode === 'fixed'" @click="pickLoc = true">
            <Icon name="map-marker" size="sm" /> {{ location?.path || location?.name || 'Scan the location label or choose…' }}
          </button>
        </div>
      </div>
      <PromptFields v-if="batchPrompts.length" v-model="batch" :prompts="batchPrompts" :armed-key="armed.startsWith('p:') ? armed.slice(2) : ''" />
      <div v-if="message" class="notice info small">{{ message }}</div>
      <button class="btn primary large block" type="button" @click="start">Start receiving</button>
    </div>

    <template v-else>
      <div class="card">
        <div class="row wrap mb small">
          <span class="chip info">{{ type?.name }}</span>
          <span v-if="location" class="chip"><Icon name="map-marker" size="sm" /> {{ location.path || location.name }}</span>
          <span v-for="p in batchPrompts.filter((x) => batch[x.key])" :key="p.key" class="chip">{{ p.label }}: {{ batch[p.key] }}</span>
          <button class="btn ghost small" type="button" @click="step = 'setup'">Change</button>
        </div>
        <form @submit.prevent="save">
          <div class="form-grid two">
            <div v-if="o.code !== 'auto'" class="field" :class="{ armed: armed === 'code', required: o.code === 'scan' }">
              <label>QuickIMS label</label>
              <ScanField v-model="form.code" code-mode :placeholder="o.code === 'scan' ? 'Scan the pre-printed label' : 'Scan a pre-printed label, or leave empty'" />
            </div>
            <div class="field">
              <label>Name</label>
              <input v-model="form.name" :placeholder="type?.name_template ? 'Automatic' : type?.name" />
            </div>
            <div v-if="type?.tracking === 'bulk'" class="field">
              <label>Quantity ({{ type.unit }})</label>
              <input v-model.number="form.quantity" type="number" min="0" step="any" />
            </div>
          </div>
          <FieldInputs v-if="fields.length" v-model="form.attributes" :fields="fields" :errors="errors" :armed-key="armed.startsWith('f:') ? armed.slice(2) : ''" />
          <PromptFields v-if="itemPrompts.length" v-model="form.prompts" :prompts="itemPrompts" :armed-key="armed.startsWith('p:') ? armed.slice(2) : ''" />
          <div v-if="form.extra.length" class="small mb">Extra codes: <span v-for="(x, i) in form.extra" :key="i" class="chip">{{ x.value }} <a href="#" @click.prevent="form.extra.splice(i, 1)">×</a></span></div>
          <div v-if="message" class="notice warn small">{{ message }}</div>
          <button class="btn primary large block" type="submit"><Icon name="check" /> Save item</button>
        </form>
      </div>
      <OpLog :rows="rows" :state-of="stateOf" :counts="counts" @print="printFor = $event" />
    </template>

    <LocationPicker v-if="pickLoc" @pick="location = $event; pickLoc = false" @close="pickLoc = false" />
    <PrintDialog v-if="printFor" :targets="[{ type: 'item', id: printFor.id }]" :title="`Label for ${printFor.name}`" @close="printFor = null" />
  </div>
</template>
