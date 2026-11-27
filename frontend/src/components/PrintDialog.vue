<script setup>
// Print labels for items/locations. Network printers (Bixolon over LAN) print directly from
// the server; "browser" printers get a PDF sized exactly to the label.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { blobOf, post } from '@/lib/api'
import { device, devicePrinter, saveDevice, store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const props = defineProps({
  targets: { type: Array, required: true }, // [{type: 'item'|'location', id}]
  title: { type: String, default: 'Print label' },
})
const emit = defineEmits(['close', 'printed'])

const kind = computed(() => props.targets[0]?.type || 'item')
const templates = computed(() => store.templates.filter((t) => t.target === kind.value || t.target === 'any'))
const templateId = ref(null)
const printerId = ref(devicePrinter()?.id ?? 'pdf')
const copies = ref(1)
const busy = ref(false)
const previewUrl = ref('')
const remember = ref(false)

const printer = computed(() => store.printers.find((p) => p.id === printerId.value) || null)

function initTemplate() {
  const pref = kind.value === 'location' ? device.templateLocation : device.templateItem
  templateId.value = templates.value.some((t) => t.id === pref) ? pref : null
}

async function previewFromTemplate() {
  try {
    const blob = await blobOf('POST', '/api/labels/render', {
      targets: [props.targets[0]], template_id: templateId.value || undefined, format: 'png', dpi: printer.value?.dpi || 203,
    })
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = URL.createObjectURL(blob)
  } catch {
    previewUrl.value = ''
  }
}

onMounted(() => {
  initTemplate()
  previewFromTemplate()
})
watch([templateId, printerId], previewFromTemplate)
onBeforeUnmount(() => previewUrl.value && URL.revokeObjectURL(previewUrl.value))

async function doPrint() {
  busy.value = true
  try {
    if (remember.value) {
      device.printerId = printer.value?.id ?? null
      if (kind.value === 'location') device.templateLocation = templateId.value
      else device.templateItem = templateId.value
      saveDevice()
    }
    if (printer.value && printer.value.kind === 'zpl_tcp') {
      const r = await post('/api/labels/print', {
        printer_id: printer.value.id, targets: props.targets, template_id: templateId.value || undefined, copies: copies.value,
      })
      toast(`Sent ${r.labels} label${r.labels > 1 ? 's' : ''} to ${printer.value.name}`, 'ok')
    } else {
      const blob = await blobOf('POST', '/api/labels/render', {
        targets: props.targets, template_id: templateId.value || undefined, format: 'pdf', copies: copies.value,
        dpi: printer.value?.dpi || 300,
      })
      const url = URL.createObjectURL(blob)
      const w = window.open(url, '_blank')
      if (!w) toast('Allow pop-ups to open the label PDF', 'warn')
      setTimeout(() => URL.revokeObjectURL(url), 60000)
    }
    emit('printed')
    emit('close')
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :title="title" @close="emit('close')">
    <div class="label-preview mb">
      <img v-if="previewUrl" :src="previewUrl" alt="Label preview" style="max-height: 180px" />
      <span v-else class="muted small">Preview…</span>
    </div>
    <div class="form-grid two">
      <div class="field">
        <label>Template</label>
        <select v-model="templateId">
          <option :value="null">Automatic (type default)</option>
          <option v-for="t in templates" :key="t.id" :value="t.id">{{ t.name }} · {{ t.width_mm }}×{{ t.height_mm }} mm</option>
        </select>
      </div>
      <div class="field">
        <label>Printer</label>
        <select v-model="printerId">
          <option v-for="p in store.printers" :key="p.id" :value="p.id">{{ p.name }}{{ p.kind === 'zpl_tcp' ? ` (${p.host})` : ' (PDF)' }}</option>
          <option value="pdf">PDF in the browser</option>
        </select>
      </div>
      <div class="field">
        <label>Copies</label>
        <input v-model.number="copies" type="number" min="1" max="100" />
      </div>
      <div class="field" style="justify-content: flex-end">
        <label class="check"><input v-model="remember" type="checkbox" /> Use as default on this device</label>
      </div>
    </div>
    <p v-if="targets.length > 1" class="small muted">{{ targets.length }} labels will be printed.</p>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="busy" @click="doPrint">
        <Icon name="printer" size="sm" /> {{ printer && printer.kind === 'zpl_tcp' ? 'Print' : 'Open PDF' }}
      </button>
    </template>
  </Modal>
</template>
