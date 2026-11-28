<script setup>
// Print labels for items/locations. Network and server-USB printers print from the server, a BIXOLON printer on
// this computer prints through BIXOLON Web Print SDK (lib/printing.js); "browser" printers get a PDF sized
// exactly to the label.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { blobOf } from '@/lib/api'
import { printLabels, printerPlace, printsDirectly, rollFit } from '@/lib/printing'
import { device, devicePrinter, saveDevice, store } from '@/lib/store'
import { toast } from '@/lib/ui'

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
const problem = ref(null) // {message, hint, code} of the last failed print

const printer = computed(() => store.printers.find((p) => p.id === printerId.value) || null)
const direct = computed(() => printsDirectly(printer.value))
const FIT_NOTE = { turned: ' · turned to fit', too_wide: ' · too wide for this printer' }
// The template the server will use when it is known here: the chosen one, else the printer's default. (Without
// either, the item/location type decides; a label that does not fit is then refused with a clear message.)
const effectiveTemplate = computed(() => {
  const id = templateId.value || printer.value?.default_template_id
  return (id && store.templates.find((t) => t.id === id)) || null
})
const fit = computed(() => rollFit(effectiveTemplate.value, printer.value))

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
watch([templateId, printerId], () => {
  problem.value = null
  previewFromTemplate()
})
onBeforeUnmount(() => previewUrl.value && URL.revokeObjectURL(previewUrl.value))

async function doPrint() {
  busy.value = true
  problem.value = null
  try {
    if (remember.value) {
      device.printerId = printer.value?.id ?? null
      if (kind.value === 'location') device.templateLocation = templateId.value
      else device.templateItem = templateId.value
      saveDevice()
    }
    const r = await printLabels({ printer: printer.value, targets: props.targets, template_id: templateId.value, copies: copies.value })
    if (!r.pdf) toast(r.message, 'ok')
    emit('printed')
    emit('close')
  } catch (e) {
    problem.value = { message: e.message, hint: e.hint || '', code: e.code || '' }
  } finally {
    busy.value = false
  }
}
const reload = () => location.reload()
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
        <select v-model="templateId" data-testid="print-template">
          <option :value="null">Automatic (type default)</option>
          <option v-for="t in templates" :key="t.id" :value="t.id">{{ t.name }} · {{ t.width_mm }}×{{ t.height_mm }} mm{{ FIT_NOTE[rollFit(t, printer)] || '' }}</option>
        </select>
      </div>
      <div class="field">
        <label>Printer</label>
        <select v-model="printerId" data-testid="print-printer">
          <option v-for="p in store.printers" :key="p.id" :value="p.id">{{ p.name }} ({{ printerPlace(p) }})</option>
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
    <p v-if="fit === 'turned'" class="small muted">The label is wider than the printer's {{ printer.options.paper_mm }} mm roll prints, so it is turned 90° to fit.</p>
    <div v-if="fit === 'too_wide'" class="notice warn small"><Icon name="alert-outline" size="sm" /><div>This template is wider than {{ printer.name }} can print on its {{ printer.options.paper_mm }} mm roll. Choose a narrower template (for example one of the 40 mm roll templates).</div></div>
    <p v-if="targets.length > 1" class="small muted">{{ targets.length }} labels will be printed.</p>
    <div v-if="problem" class="notice error small" data-testid="print-error">
      <Icon name="alert-circle" size="sm" />
      <div>
        <div>{{ problem.message }}</div>
        <div v-if="problem.hint" class="muted">{{ problem.hint }}</div>
        <button v-if="problem.code === 'reload'" class="btn small mt" type="button" @click="reload">Reload page</button>
      </div>
    </div>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="busy" data-testid="print-submit" @click="doPrint">
        <Icon name="printer" size="sm" /> {{ direct ? 'Print' : 'Open PDF' }}
      </button>
    </template>
  </Modal>
</template>
