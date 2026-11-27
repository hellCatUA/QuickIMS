<script setup>
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { api, post } from '@/lib/api'
import { can, devicePrinter, store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const count = ref(10)
const source = ref('item:' + (store.itemTypes[0]?.id ?? ''))
const prefix = ref('')
const templateId = ref(store.templates.find((t) => t.target === 'blank' && t.is_default)?.id ?? null)
const printerId = ref(devicePrinter()?.kind === 'zpl_tcp' ? devicePrinter().id : 'pdf')
const busy = ref(false)
const lastBatch = ref(null)

const blankTemplates = computed(() => store.templates.filter((t) => t.target === 'blank' || t.target === 'any'))
const sourceInfo = computed(() => {
  const [kind, id] = source.value.split(':')
  if (kind === 'item') {
    const t = store.itemTypes.find((x) => String(x.id) === id)
    return t ? `${t.code_prefix || '(no prefix)'} + ${t.code_length} ${t.code_mode === 'sequential' ? 'digits, sequential' : 'random characters'}` : ''
  }
  if (kind === 'location') {
    const t = store.locationTypes.find((x) => String(x.id) === id)
    return t ? `${t.code_prefix || '(no prefix)'} + ${t.code_length} ${t.code_mode === 'sequential' ? 'digits, sequential' : 'random characters'}` : ''
  }
  return ''
})

async function generate() {
  busy.value = true
  try {
    const [kind, id] = source.value.split(':')
    const body = { count: count.value, template_id: templateId.value || undefined }
    if (kind === 'item') body.item_type_id = Number(id)
    else if (kind === 'location') body.location_type_id = Number(id)
    else body.prefix = prefix.value
    if (printerId.value !== 'pdf') {
      const r = await post('/api/labels/blank', { ...body, printer_id: printerId.value })
      lastBatch.value = r
      toast(`${r.codes.length} labels sent to the printer`, 'ok')
    } else {
      const res = await api('POST', '/api/labels/blank', { ...body, format: 'pdf', dpi: 300 }, { raw: true })
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      if (!window.open(url, '_blank')) toast('Allow pop-ups to open the PDF', 'warn')
      setTimeout(() => URL.revokeObjectURL(url), 60000)
      lastBatch.value = { batch: res.headers.get('X-Batch') }
    }
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head">
      <h1>Labels</h1>
      <RouterLink v-if="can.admin()" class="btn" to="/settings/labels"><Icon name="pencil" size="sm" /> Templates</RouterLink>
    </div>
    <div class="card">
      <h2>Pre-printed QR labels</h2>
      <p class="small muted">Print a stack of labels with new, reserved codes. Stick one on an item or box while receiving and scan it - the item gets that code.</p>
      <div class="form-grid two">
        <div class="field"><label>How many</label><input v-model.number="count" type="number" min="1" max="500" /></div>
        <div class="field">
          <label>Codes like</label>
          <select v-model="source">
            <optgroup label="Item types"><option v-for="t in store.itemTypes" :key="'i' + t.id" :value="'item:' + t.id">{{ t.name }}</option></optgroup>
            <optgroup label="Location types"><option v-for="t in store.locationTypes" :key="'l' + t.id" :value="'location:' + t.id">{{ t.name }}</option></optgroup>
            <option value="custom:">Custom prefix</option>
          </select>
          <span class="help">{{ sourceInfo }}</span>
        </div>
        <div v-if="source === 'custom:'" class="field"><label>Prefix</label><input v-model="prefix" class="mono" placeholder="e.g. QI-" /></div>
        <div class="field">
          <label>Template</label>
          <select v-model="templateId"><option :value="null">Default</option><option v-for="t in blankTemplates" :key="t.id" :value="t.id">{{ t.name }} · {{ t.width_mm }}×{{ t.height_mm }} mm</option></select>
        </div>
        <div class="field">
          <label>Printer</label>
          <select v-model="printerId">
            <option v-for="p in store.printers.filter((x) => x.kind === 'zpl_tcp')" :key="p.id" :value="p.id">{{ p.name }} ({{ p.host }})</option>
            <option value="pdf">PDF in the browser</option>
          </select>
        </div>
      </div>
      <button class="btn primary" type="button" :disabled="busy || count < 1" @click="generate"><Icon name="printer" size="sm" /> Print {{ count }} labels</button>
      <p v-if="lastBatch?.batch" class="small muted mt">Batch {{ lastBatch.batch }}<template v-if="lastBatch.codes"> · {{ lastBatch.codes[0] }} … {{ lastBatch.codes.at(-1) }}</template></p>
    </div>
    <div class="card">
      <h2>Templates</h2>
      <div class="list">
        <div v-for="t in store.templates" :key="t.id" class="list-item">
          <Icon name="label-outline" class="muted" />
          <span class="grow"><span class="title">{{ t.name }}</span><span class="sub">{{ t.target }} · {{ t.width_mm }}×{{ t.height_mm }} mm<template v-if="t.is_default"> · default</template></span></span>
        </div>
      </div>
    </div>
  </div>
</template>
