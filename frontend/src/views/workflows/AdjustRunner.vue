<script setup>
// Consume / restock quantity-tracked items: choose the location, scan the item label or the
// product barcode, enter how many.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import ScanField from '@/components/ScanField.vue'
import { get } from '@/lib/api'
import { lookupCode } from '@/lib/lookup'
import { onScan } from '@/lib/scanner/bus'
import { find } from '@/lib/store'
import { feedback } from '@/lib/ui'
import OpLog from './OpLog.vue'
import { useOpLog } from './common'

const props = defineProps({ wf: { type: Object, required: true } })
const o = computed(() => props.wf.options)
const loc = ref(null)
const pickLoc = ref(false)
const ask = ref(null) // {target, label, qty}
const note = ref('')
const manual = ref('')
const message = ref('')
const { rows, run, stateOf, counts } = useOpLog()
const verb = computed(() => ({ remove: 'Take out', add: 'Add', set: 'Count' })[o.value.mode])

onMounted(async () => {
  if (o.value.location.mode === 'fixed' && o.value.location.location_id) {
    try {
      const l = await get(`/api/locations/${o.value.location.location_id}`)
      loc.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      /* offline */
    }
  }
})

async function onScanned({ value, source = 'manual' }) {
  message.value = ''
  const res = await lookupCode(value).catch(() => null)
  const l = res?.matches.find((m) => m.entity_type === 'location')
  if (l && res.matches.length === 1 && o.value.location.mode !== 'fixed') {
    loc.value = { id: l.id, name: l.location.name, path: l.location.full_path }
    return feedback.ok()
  }
  const item = res?.matches.find((m) => m.entity_type === 'item')
  const type = res?.matches.find((m) => m.entity_type === 'item_type')
  if (item) {
    ask.value = { target: { type: 'item', id: item.id }, label: item.item.name, qty: 1 }
    return feedback.read(source)
  }
  if (type) {
    if (!loc.value) {
      feedback.error()
      return (message.value = 'Scan the location first - the product code does not say which stock to change')
    }
    ask.value = { target: { code: value }, label: find.type(type.id)?.name || value, qty: 1 }
    return feedback.read(source)
  }
  if (res?.offline) {
    ask.value = { target: { code: value }, label: value, qty: 1 }
    return feedback.read(source)
  }
  feedback.error()
  message.value = `${value} is not in QuickIMS`
}
let off = null
onMounted(() => (off = onScan(onScanned)))
onBeforeUnmount(() => off?.())

function confirm() {
  const a = ask.value
  ask.value = null
  run('adjust', {
    workflow_id: props.wf.id, target: a.target, mode: o.value.mode, quantity: Number(a.qty),
    location: loc.value ? { id: loc.value.id } : null, note: note.value || null,
  }, a.label, `${verb.value} ${a.qty}`)
}
// v: the field's text; source: where a scan came from ('keyboard', 'camera', 'serial'), none for Enter (typed)
function typed(v, source = 'manual') {
  if (v.trim()) onScanned({ value: v.trim(), source })
  manual.value = ''
}
</script>

<template>
  <div>
    <div class="card">
      <div v-if="o.location.mode !== 'none'" class="field">
        <label>Stock location</label>
        <button class="btn" type="button" style="justify-content: flex-start" :disabled="o.location.mode === 'fixed'" @click="pickLoc = true">
          <Icon name="map-marker" size="sm" /> {{ loc ? loc.path || loc.name : 'Scan the shelf label or choose…' }}
        </button>
      </div>
      <div v-if="o.note !== 'none'" class="field"><label>Note</label><input v-model="note" placeholder="e.g. job number" /></div>
      <div class="field mb0"><ScanField v-model="manual" placeholder="Scan the item label or product barcode" @scan="typed" @enter="typed" /></div>
      <div v-if="message" class="notice warn small mt">{{ message }}</div>
    </div>
    <OpLog :rows="rows" :state-of="stateOf" :counts="counts" />
    <LocationPicker v-if="pickLoc" @pick="loc = $event; pickLoc = false" @close="pickLoc = false" />
    <Modal v-if="ask" :title="ask.label" @close="ask = null">
      <div class="field"><label>{{ verb }} how many?</label><input v-model.number="ask.qty" type="number" min="0" step="any" autofocus @keydown.enter="confirm" /></div>
      <template #footer><button class="btn primary" type="button" @click="confirm">{{ verb }}</button></template>
    </Modal>
  </div>
</template>
