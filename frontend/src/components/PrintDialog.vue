<script setup>
// Print labels for items/locations. Network and server-USB printers print from the server, a BIXOLON printer on
// this computer prints through BIXOLON Web Print SDK (lib/printing.js); "browser" printers get a PDF sized
// exactly to the label.
// The template starts on Automatic: the server chooses it per label - the item's status template, its category's
// (inherited), this device's default ("Use as default on this device", sent as fallback_template_id), the printer's
// default, the type's - and the first option names what it chose for the first label and why. A template chosen
// here wins over all of them. The preview asks with the same template, fallback and printer as the print.
// A workflow that prints with "Ask" passes its own Label template and Copies, so the dialog opens on them (a workflow's
// template is chosen like one picked here); with its template on Automatic the dialog opens on Automatic.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { api, get } from '@/lib/api'
import { printLabels, printerPlace, printsDirectly, rollFit, rollLayout } from '@/lib/printing'
import { device, devicePrinter, find, saveDevice, store } from '@/lib/store'
import { toast } from '@/lib/ui'

const props = defineProps({
  targets: { type: Array, required: true }, // [{type: 'item'|'location', id}]
  title: { type: String, default: 'Print label' },
  defaultTemplate: { type: Number, default: null }, // a workflow's Label template (null = Automatic)
  defaultCopies: { type: Number, default: 1 }, // a workflow's Copies
})
const emit = defineEmits(['close', 'printed'])

const kind = computed(() => props.targets[0]?.type || 'item')
const templates = computed(() => store.templates.filter((t) => t.target === kind.value || t.target === 'any'))
// null = Automatic: the dialog opens on it, or on the template of the workflow that opened it
const templateId = ref(templates.value.some((t) => t.id === props.defaultTemplate) ? props.defaultTemplate : null)
// this device's default ("Use as default on this device"): below the status and category templates
const fallbackId = computed(() => {
  const id = kind.value === 'location' ? device.templateLocation : device.templateItem
  return templates.value.some((t) => t.id === id) ? id : null
})
const reported = ref(null) // {id, reason} the server chose for the first label (headers of the preview)
const entity = ref(null) // the first target's item / location (for "status RMA", "category Switches", "type Device")
const printerId = ref(devicePrinter()?.id ?? 'pdf')
const copies = ref(Math.min(100, Math.max(1, Math.round(Number(props.defaultCopies)) || 1)))
const busy = ref(false)
const previewUrl = ref('')
const remember = ref(false)
const problem = ref(null) // {message, hint, code} of the last failed print
const promptHint = ref('') // Web Print SDK: the browser may ask for local network access (shown here, not as a toast)

const printer = computed(() => store.printers.find((p) => p.id === printerId.value) || null)
const direct = computed(() => printsDirectly(printer.value))
const FIT_NOTE = { turned: ' · turned to fit', upright: ' · prints upright', too_wide: ' · too wide for this printer' }
// The template the label prints with: the chosen one, else the one the server reported for the first label.
const effectiveTemplate = computed(() => {
  const id = templateId.value || reported.value?.id
  return (id && store.templates.find((t) => t.id === id)) || null
})
/** "Item RMA 32x40 - 40 mm roll" -> "Item RMA 32x40": the name without its roll note. */
const shortName = (name) => String(name || '').split(' - ')[0]
/** The category in the item's chain (itself, then its parents) whose template it is. */
function categoryWith(categoryId, templateId) {
  const seen = new Set()
  let c = find.category(categoryId)
  while (c && !seen.has(c.id)) {
    seen.add(c.id)
    if (c.label_template_id === templateId) return c
    c = c.parent_id ? find.category(c.parent_id) : null
  }
  return null
}
/** Why the server chose its template: "status RMA", "category Switches", "this device's default", ... */
const reasonText = computed(() => {
  const r = reported.value
  const e = entity.value
  const word = kind.value === 'location' ? 'locations' : 'items'
  switch (r?.reason) {
    case 'status': return e?.status?.name ? `status ${e.status.name}` : 'status'
    case 'category': {
      const c = categoryWith(e?.category?.id, r.id)
      return c ? `category ${c.name}` : 'category'
    }
    case 'device': return "this device's default"
    case 'printer': return 'printer default'
    case 'type': return e?.type?.name ? `type ${e.type.name}` : 'type'
    case 'default': return `default for ${word}`
    case 'first': return `the first template for ${word}`
    default: return ''
  }
})
/** The first option: "Automatic – Item RMA 32x40 (status RMA)"; several labels choose one each. */
const automaticText = computed(() => {
  if (props.targets.length > 1) return 'Automatic (each label by its status, category or type)'
  const t = reported.value?.id ? find.template(reported.value.id) : null
  if (!t) return 'Automatic'
  return `Automatic – ${shortName(t.name)}${reasonText.value ? ` (${reasonText.value})` : ''}`
})
const layout = computed(() => rollLayout(effectiveTemplate.value, printer.value))
const fit = computed(() => layout.value?.fit ?? null)
// While a direct print runs: where it goes; a network printer that does not answer takes three tries.
const progress = computed(() => {
  const p = printer.value
  if (!busy.value || !direct.value || !p) return ''
  const slow = p.kind === 'escpos_tcp' || p.kind === 'zpl_tcp' ? ' If the printer does not answer, this takes up to about 20 seconds.' : ''
  return `Sending to ${p.name} (${printerPlace(p)})…${slow}`
})

/** The first target's item or location, for the reason of the Automatic choice (best effort). */
async function loadEntity() {
  const t = props.targets[0]
  if (!t?.id || props.targets.length > 1) return
  try {
    entity.value = await get(t.type === 'location' ? `/api/locations/${t.id}` : `/api/items/${t.id}`)
  } catch {
    entity.value = null
  }
}

let previewSeq = 0
async function previewFromTemplate() {
  const seq = ++previewSeq
  try {
    // the same template, fallback and printer as the print (lib/printing.js printLabels), so the preview is the print
    const res = await api('POST', '/api/labels/render', {
      targets: [props.targets[0]], template_id: templateId.value || undefined, fallback_template_id: fallbackId.value || undefined,
      printer_id: direct.value ? printer.value.id : undefined, format: 'png', dpi: printer.value?.dpi || 203,
    }, { raw: true })
    const id = Number(res.headers.get('X-Template-Id')) || null
    const reason = res.headers.get('X-Template-Reason') || ''
    const blob = await res.blob()
    if (seq !== previewSeq) return
    reported.value = id ? { id, reason } : null
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = URL.createObjectURL(blob)
  } catch {
    if (seq !== previewSeq) return
    previewUrl.value = ''
    reported.value = null
  }
}

onMounted(() => {
  loadEntity()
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
  promptHint.value = ''
  try {
    if (remember.value) {
      device.printerId = printer.value?.id ?? null
      if (kind.value === 'location') device.templateLocation = templateId.value
      else device.templateItem = templateId.value
      saveDevice()
    }
    const r = await printLabels({
      printer: printer.value, targets: props.targets, template_id: templateId.value, fallback_template_id: fallbackId.value,
      copies: copies.value, onPrompt: (hint) => (promptHint.value = hint),
    })
    if (!r.pdf) toast(r.message, 'ok')
    emit('printed')
    emit('close')
  } catch (e) {
    problem.value = { message: e.message, hint: e.hint || '', code: e.code || '' }
  } finally {
    busy.value = false
    promptHint.value = ''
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
      <div class="field pd-template">
        <label>Template</label>
        <select v-model="templateId" data-testid="print-template">
          <option :value="null">{{ automaticText }}</option>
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
    <p v-if="fit === 'turned'" class="small muted" data-testid="print-fit-note">The label is wider than the {{ layout.printableMm }} mm the printer prints on its {{ layout.paperMm }} mm roll, so it is printed turned by {{ layout.rotation }}° to fit.</p>
    <p v-else-if="fit === 'upright'" class="small muted" data-testid="print-fit-note">This label fits the {{ layout.paperMm }} mm roll as designed, so it prints upright: the printer's Rotate setting ({{ layout.rotate }}°) would make it too wide.</p>
    <div v-if="fit === 'too_wide'" class="notice warn small" data-testid="print-fit-note"><Icon name="alert-outline" size="sm" />
      <div v-if="layout.sideways">The printer's Rotate setting ({{ layout.rotate }}°) turns this template sideways, so it is too wide for the {{ layout.paperMm }} mm roll. An administrator can turn on "Rotate labels that are too wide" or set Rotate to 0° under Administration → Printers.</div>
      <div v-else>This template is wider than {{ printer.name }} can print on its {{ layout.paperMm }} mm roll. Choose a narrower template (for example one of the 40 mm roll templates).</div>
    </div>
    <p v-if="targets.length > 1" class="small muted">{{ targets.length }} labels will be printed.</p>
    <div v-if="problem" class="notice error small" data-testid="print-error">
      <Icon name="alert-circle" size="sm" />
      <div>
        <div>{{ problem.message }}</div>
        <div v-if="problem.hint" class="muted">{{ problem.hint }}</div>
        <button v-if="problem.code === 'reload'" class="btn small mt" type="button" @click="reload">Reload page</button>
      </div>
    </div>
    <p v-if="busy && (progress || promptHint)" class="small muted mb0" data-testid="print-progress">{{ promptHint || progress }}</p>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="busy" data-testid="print-submit" @click="doPrint">
        <Icon :name="busy ? 'sync' : 'printer'" size="sm" :class="{ spin: busy }" />
        {{ busy ? (direct ? 'Printing…' : 'Opening PDF…') : direct ? 'Print' : 'Open PDF' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
/* the Automatic option names its template and why: it gets the whole row */
.pd-template { grid-column: 1 / -1; }
</style>
