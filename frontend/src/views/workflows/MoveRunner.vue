<script setup>
// Move: scan the destination (shelf, box, site), then everything you put there.
// Scanning another location label asks whether to move that box inside, or switch destination.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import ScanField from '@/components/ScanField.vue'
import { get } from '@/lib/api'
import { normalizeCode } from '@/lib/codes'
import { resolveOne } from '@/lib/lookup'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { feedback, fmtQty } from '@/lib/ui'
import OpLog from './OpLog.vue'
import { outcomeSound, targetKey, useOpLog } from './common'

const props = defineProps({ wf: { type: Object, required: true } })
const route = useRoute()
const o = computed(() => props.wf.options)
const dest = ref(null)
const pickLoc = ref(false)
const manual = ref('')
const message = ref('')
const locChoice = ref(null) // scanned location while a destination is set
const qtyFor = ref(null) // {hit, qty}
// The run's session (design F5): an item moved to a destination in this run is not moved there again; a new destination
// moves it (also back to an earlier one). A part of a stock moved (a quantity) can be moved again: the rest is still
// where it was.
const { rows, run, stateOf, counts, repeatOf } = useOpLog()
const destKey = () => (dest.value.id ? `location:${dest.value.id}` : `code:${normalizeCode(dest.value.code)}`)

onMounted(async () => {
  const id = o.value.location.mode === 'fixed' ? o.value.location.location_id : route.query.location_id
  if (id) {
    try {
      const l = await get(`/api/locations/${id}`)
      dest.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      /* offline */
    }
  }
})

function moveItem(hit, value, quantity = null) {
  const where = dest.value.id ? { id: dest.value.id } : { code: dest.value.code }
  const payload = { workflow_id: props.wf.id, target: hit ? { type: 'item', id: hit.id } : { code: value }, location: where, status_id: o.value.status_id || null }
  if (quantity !== null) payload.quantity = quantity
  const keys = quantity === null ? [targetKey(hit, value)] : []
  run('move', payload, hit?.item?.name || value, `→ ${dest.value.path || dest.value.name}${quantity !== null ? ` (${quantity})` : ''}`, { keys, tag: destKey() })
}

async function onScanned({ value, source = 'manual' }) {
  message.value = ''
  const { hit, error, res } = await resolveOne(value, ['item', 'location'])
  if (error) {
    feedback.error()
    return (message.value = error)
  }
  if (!dest.value) {
    if (hit?.entity_type === 'location') {
      dest.value = { id: hit.id, name: hit.location.name, path: hit.location.full_path }
      return feedback.ok()
    }
    if (!hit && res?.offline) {
      // Not known on this device yet: the server resolves the code when the queue is sent.
      dest.value = { code: value, name: value, path: `${value} (offline)` }
      return feedback.warn()
    }
    feedback.error()
    return (message.value = 'Scan the destination location first')
  }
  if (hit?.entity_type === 'location') {
    if (hit.id === dest.value.id) return feedback.read(source)
    if (o.value.location.mode === 'fixed' || !o.value.allow_locations) {
      if (!o.value.allow_locations && o.value.location.mode !== 'fixed') {
        dest.value = { id: hit.id, name: hit.location.name, path: hit.location.full_path }
        return feedback.ok()
      }
    }
    locChoice.value = hit
    return feedback.read(source)
  }
  if (!hit && !res?.offline) {
    feedback.error()
    return (message.value = `${value} is not in QuickIMS`)
  }
  const again = repeatOf(targetKey(hit, value))
  if (again && again.row.tag === destKey()) {
    doubleScan('workflows', source, outcomeSound(again.state))
    return (message.value = `Already moved to ${dest.value.name} in this run`)
  }
  if (hit?.item && o.value.ask_quantity && (hit.item.tracking === 'bulk' || (hit.item.quantity && hit.item.quantity !== 1))) {
    qtyFor.value = { hit, value, qty: hit.item.quantity }
    return feedback.read(source)
  }
  moveItem(hit, value)
}
let off = null
onMounted(() => (off = onScan(onScanned)))
onBeforeUnmount(() => off?.())

function moveLocationInside() {
  const hit = locChoice.value
  locChoice.value = null
  const where = dest.value.id ? { id: dest.value.id } : { code: dest.value.code }
  run('move', { workflow_id: props.wf.id, target: { type: 'location', id: hit.id }, location: where }, hit.location.name, `→ ${dest.value.path || dest.value.name}`)
}
function switchDestination() {
  const hit = locChoice.value
  locChoice.value = null
  dest.value = { id: hit.id, name: hit.location.name, path: hit.location.full_path }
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
      <div class="field">
        <label>Destination</label>
        <button class="btn large" type="button" style="justify-content: flex-start" :disabled="o.location.mode === 'fixed'" @click="pickLoc = true">
          <Icon name="map-marker" /> {{ dest ? dest.path || dest.name : 'Scan the destination label (shelf, box, site)…' }}
        </button>
      </div>
      <div class="field mb0">
        <ScanField v-model="manual" :placeholder="dest ? 'Scan what goes there' : 'Scan the destination first'" @scan="typed" @enter="typed" />
      </div>
      <div v-if="message" class="notice warn small mt">{{ message }}</div>
    </div>
    <OpLog :rows="rows" :state-of="stateOf" :counts="counts" />

    <LocationPicker v-if="pickLoc" @pick="dest = $event; pickLoc = false" @close="pickLoc = false" />
    <Modal v-if="locChoice" :title="locChoice.location.name" @close="locChoice = null">
      <p>You scanned a location label.</p>
      <div class="col">
        <button class="btn primary block" type="button" @click="moveLocationInside">Move {{ locChoice.location.name }} (with everything in it) into {{ dest.name }}</button>
        <button class="btn block" type="button" @click="switchDestination">Make {{ locChoice.location.name }} the new destination</button>
      </div>
    </Modal>
    <Modal v-if="qtyFor" :title="qtyFor.hit.item.name" @close="qtyFor = null">
      <div class="field">
        <label>How many to move? (in stock: {{ fmtQty(qtyFor.hit.item.quantity) }})</label>
        <input v-model.number="qtyFor.qty" type="number" min="0" step="any" autofocus />
      </div>
      <template #footer>
        <button class="btn primary" type="button" @click="moveItem(qtyFor.hit, qtyFor.value, qtyFor.qty >= qtyFor.hit.item.quantity ? null : qtyFor.qty); qtyFor = null">Move</button>
      </template>
    </Modal>
  </div>
</template>
