<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import ScanField from '@/components/ScanField.vue'
import { get, net, patch, post } from '@/lib/api'
import { submitOp } from '@/lib/offline/queue'
import { printLabels, printsDirectly, toastPrintError } from '@/lib/printing'
import { onScan } from '@/lib/scanner/bus'
import { categoryPath, devicePrinter, find, itemFields, store } from '@/lib/store'
import { detectTracking } from '@/lib/tracking'
import { toast } from '@/lib/ui'

const props = defineProps({ id: { type: Number, default: null } })
const route = useRoute()
const router = useRouter()
const editing = computed(() => !!props.id)
const saving = ref(false)
const errors = ref({})
const formError = ref('')
const pickLoc = ref(false)
const printAfter = ref(!!devicePrinter())

const form = reactive({
  item_type_id: null, name: '', code: '', category_id: null, status_id: null, location: null, quantity: 1,
  attributes: {}, notes: '', identifiers: [],
})
const type = computed(() => find.type(form.item_type_id))
const fields = computed(() => itemFields(form.item_type_id, form.category_id))
const namePlaceholder = computed(() => (type.value?.name_template ? `Automatic: ${type.value.name_template}` : type.value?.name || ''))

onMounted(async () => {
  if (editing.value) {
    try {
      const it = await get(`/api/items/${props.id}`)
      Object.assign(form, {
        item_type_id: it.type?.id, name: it.name, code: it.code, category_id: it.category?.id ?? null, status_id: it.status?.id ?? null,
        location: it.location, quantity: it.quantity, attributes: { ...it.attributes }, notes: it.notes || '',
      })
    } catch (e) {
      formError.value = e.message
    }
    return
  }
  const q = route.query
  form.item_type_id = Number(q.type_id) || store.itemTypes.find((t) => !t.is_archived)?.id || null
  if (q.code) form.code = String(q.code)
  if (q.identifier) {
    const value = String(q.identifier)
    const t = detectTracking(value)
    form.identifiers.push({ kind: t.length && t[0].strength !== 'weak' ? 'tracking' : 'serial', value })
  }
  if (q.location_id) {
    try {
      const loc = await get(`/api/locations/${q.location_id}`)
      form.location = { id: loc.id, name: loc.name, path: loc.full_path }
    } catch {
      /* ignore */
    }
  }
})

watch(
  () => form.item_type_id,
  (id, old) => {
    const t = find.type(id)
    if (!t || editing.value) return
    if (old === null || old === undefined || form.category_id === find.type(old)?.category_id) form.category_id = t.category_id
    form.status_id = t.default_status_id || store.statuses.find((s) => s.is_default)?.id || null
  },
)

// A scan while no field has focus fills the next empty scannable field.
const armedKey = computed(() => {
  if (!editing.value && !form.code) return '__code'
  return fields.value.find((f) => f.type === 'code' && !form.attributes[f.key])?.key || ''
})
let off = null
onMounted(() => {
  off = onScan(({ value }) => {
    if (armedKey.value === '__code') form.code = value
    else if (armedKey.value) form.attributes = { ...form.attributes, [armedKey.value]: value }
    else form.identifiers.push({ kind: 'other', value })
  })
})
onBeforeUnmount(() => off?.())

function payload() {
  return {
    item_type_id: form.item_type_id, name: form.name || null, code: form.code || null, category_id: form.category_id,
    status_id: form.status_id, location_id: form.location?.id ?? null, quantity: type.value?.tracking === 'bulk' ? Number(form.quantity) : null,
    attributes: form.attributes, notes: form.notes, identifiers: form.identifiers.filter((i) => i.value.trim()),
  }
}

async function save() {
  saving.value = true
  errors.value = {}
  formError.value = ''
  try {
    let item
    if (editing.value) {
      const p = payload()
      item = await patch(`/api/items/${props.id}`, {
        item_type_id: p.item_type_id, name: p.name || undefined, category_id: p.category_id, status_id: p.status_id,
        location_id: p.location_id, quantity: p.quantity ?? undefined, attributes: p.attributes, notes: p.notes,
      })
    } else if (net.online) {
      item = await post('/api/items', payload())
    } else {
      const p = payload()
      const out = await submitOp('receive', { ...p, location: p.location_id ? { id: p.location_id } : null, merge: false }, `New ${type.value?.name}`)
      if (out.status === 'error') throw new Error(out.error)
      if (out.status === 'queued') {
        toast('Saved on this device - it will be created when the connection is back', 'warn')
        return router.push('/queue')
      }
      item = out.result.item
    }
    if (!editing.value && printAfter.value && printsDirectly(devicePrinter())) {
      const printer = devicePrinter()
      printLabels({ printer, targets: [{ type: 'item', id: item.id }] })
        .then(() => toast(`Label sent to ${printer.name}`, 'ok'))
        .catch((e) => toastPrintError(e, 'Label not printed'))
    }
    toast(editing.value ? 'Saved' : `Created ${item.code}`, 'ok')
    router.replace(`/items/${item.id}`)
  } catch (e) {
    if (e.fieldErrors) errors.value = e.fieldErrors
    formError.value = e.message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head"><h1>{{ editing ? 'Edit item' : 'New item' }}</h1></div>
    <div v-if="formError" class="notice error"><Icon name="alert-circle" size="sm" /><div>{{ formError }}</div></div>
    <form class="card" @submit.prevent="save">
      <div class="form-grid two">
        <div class="field required">
          <label>Type</label>
          <select v-model="form.item_type_id" required>
            <option v-for="t in store.itemTypes.filter((x) => !x.is_archived || x.id === form.item_type_id)" :key="t.id" :value="t.id">{{ t.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>Name</label>
          <input v-model="form.name" :placeholder="namePlaceholder" />
        </div>
        <div v-if="!editing" class="field" :class="{ armed: armedKey === '__code' }">
          <label>QuickIMS label code</label>
          <ScanField v-model="form.code" code-mode placeholder="Scan a pre-printed label, or leave empty" />
          <span class="help">Empty = a new code is generated and you can print the label.</span>
        </div>
        <div class="field">
          <label>Status</label>
          <select v-model="form.status_id"><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <div class="field">
          <label>Category</label>
          <select v-model="form.category_id"><option :value="null">—</option><option v-for="c in store.categories" :key="c.id" :value="c.id">{{ categoryPath(c.id) }}</option></select>
        </div>
        <div class="field">
          <label>Location</label>
          <div class="input-group">
            <button class="btn" type="button" style="flex: 1; justify-content: flex-start" @click="pickLoc = true"><Icon name="map-marker" size="sm" /> {{ form.location?.path || form.location?.name || 'Choose…' }}</button>
            <button v-if="form.location" class="btn ghost icon-only" type="button" @click="form.location = null"><Icon name="close" size="sm" /></button>
          </div>
        </div>
        <div v-if="type?.tracking === 'bulk'" class="field">
          <label>Quantity ({{ type.unit }})</label>
          <input v-model.number="form.quantity" type="number" min="0" step="any" />
        </div>
      </div>

      <template v-if="fields.length">
        <h3 class="mt">Details</h3>
        <FieldInputs v-model="form.attributes" :fields="fields" :errors="errors" :armed-key="armedKey" />
      </template>

      <template v-if="!editing">
        <h3 class="mt">Other codes</h3>
        <p class="small muted">Manufacturer barcode, asset tag, tracking number… Scanning any of them later finds this item.</p>
        <div v-for="(ident, i) in form.identifiers" :key="i" class="input-group mb">
          <select v-model="ident.kind" style="max-width: 9rem">
            <option value="serial">Serial</option><option value="gtin">EAN/UPC</option><option value="asset">Asset tag</option>
            <option value="mac">MAC</option><option value="imei">IMEI</option><option value="mpn">Part no.</option>
            <option value="tracking">Tracking</option><option value="other">Other</option>
          </select>
          <ScanField v-model="ident.value" code-mode :camera="false" />
          <button class="btn ghost icon-only" type="button" @click="form.identifiers.splice(i, 1)"><Icon name="close" size="sm" /></button>
        </div>
        <button class="btn small" type="button" @click="form.identifiers.push({ kind: 'serial', value: '' })"><Icon name="plus" size="sm" /> Add code</button>
      </template>

      <div class="field mt"><label>Notes</label><textarea v-model="form.notes"></textarea></div>
      <label v-if="!editing && printsDirectly(devicePrinter())" class="check mb"><input v-model="printAfter" type="checkbox" data-testid="item-print-after" /> Print label on {{ devicePrinter().name }}</label>
      <div class="btn-row">
        <button class="btn primary" :disabled="saving || !form.item_type_id" type="submit"><Icon name="check" size="sm" /> {{ editing ? 'Save' : 'Create' }}</button>
        <button class="btn" type="button" @click="router.back()">Cancel</button>
      </div>
    </form>
    <LocationPicker v-if="pickLoc" @pick="form.location = $event; pickLoc = false" @close="pickLoc = false" />
  </div>
</template>
