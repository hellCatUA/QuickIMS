<script setup>
// "Preview on the roll": what the print head prints across the whole print line, drawn by the server from the
// real ESC/POS job (POST /api/printers/preview, 1 pixel = 1 dot): gray platen, cream paper strip, the printable
// window outlined in blue, cuts in red (dashed = partial), the end of a tear-off feed in orange.
// Works with unsaved settings (the options are sent in the body).
import { onBeforeUnmount, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import { api } from '@/lib/api'

const props = defineProps({
  kind: { type: String, default: 'escpos_tcp' },
  options: { type: Object, required: true },
  dpi: { type: Number, default: 203 },
  templateId: { type: Number, default: null },
  calibrate: { type: Boolean, default: false },
})
const emit = defineEmits(['info'])

const url = ref('')
const error = ref('')
const loading = ref(false)
let timer = null
let ctl = null

function clean(o) {
  const out = {}
  for (const [k, v] of Object.entries(o || {})) if (v !== '' && v !== null && v !== undefined) out[k] = v
  return out
}

async function load() {
  ctl?.abort()
  const mine = (ctl = new AbortController())
  loading.value = true
  try {
    const res = await api('POST', '/api/printers/preview', {
      kind: props.kind, options: clean(props.options), dpi: props.dpi, template_id: props.templateId || undefined,
      calibrate: props.calibrate,
    }, { raw: true, signal: mine.signal })
    const blob = await res.blob()
    if (mine.signal.aborted) return
    const h = (k) => res.headers.get(k)
    const num = (k) => (h(k) === null || h(k) === '' ? null : Number(h(k)))
    if (url.value) URL.revokeObjectURL(url.value)
    url.value = URL.createObjectURL(blob)
    error.value = ''
    emit('info', {
      headDots: num('X-Head-Dots'), offsetDots: num('X-Offset-X-Dots'), widthDots: num('X-Print-Width-Dots'),
      templateId: num('X-Template-Id'), labelWidthMm: num('X-Label-Width-Mm'), labelHeightMm: num('X-Label-Height-Mm'),
      rotation: num('X-Label-Rotation'), pieceMm: num('X-Piece-Length-Mm'), topMarginMm: num('X-Top-Margin-Mm'),
    })
  } catch (e) {
    if (e?.name === 'AbortError' || mine.signal.aborted) return
    // No picture of the last settings that worked next to the error: it would contradict it.
    if (url.value) URL.revokeObjectURL(url.value)
    url.value = ''
    error.value = e.message
    emit('info', null)
  } finally {
    if (ctl === mine) loading.value = false
  }
}

watch(
  () => [props.kind, JSON.stringify(props.options), props.dpi, props.templateId, props.calibrate],
  () => {
    clearTimeout(timer)
    timer = setTimeout(load, 300)
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  clearTimeout(timer)
  ctl?.abort()
  if (url.value) URL.revokeObjectURL(url.value)
})
</script>

<template>
  <div class="roll-preview" data-testid="roll-preview">
    <div class="roll-frame" :class="{ loading }">
      <img v-if="url" :src="url" :alt="calibrate ? 'Alignment print on the roll' : 'Label on the roll'" data-testid="roll-preview-img" />
      <span v-else-if="!error" class="muted small">Preview…</span>
    </div>
    <div v-if="error" class="notice warn small mt" data-testid="roll-preview-error"><Icon name="alert-outline" size="sm" /><div>{{ error }}</div></div>
    <div class="legend tiny muted">
      <span><i class="sw platen"></i>no paper</span>
      <span><i class="sw paper"></i>paper (expected)</span>
      <span><i class="sw window"></i>printable width</span>
      <span><i class="sw cut"></i>cut (dashed = partial)</span>
    </div>
  </div>
</template>

<style scoped>
.roll-frame {
  background: var(--bg-sunken); border-radius: var(--radius); padding: 0.6rem; display: grid; place-items: center;
  min-height: 120px; transition: opacity 0.15s;
}
.roll-frame.loading { opacity: 0.6; }
.roll-frame img { display: block; width: 100%; max-width: 576px; height: auto; box-shadow: var(--shadow); }
.legend { display: flex; flex-wrap: wrap; gap: 0.25rem 0.9rem; margin-top: 0.4rem; }
.legend span { display: inline-flex; align-items: center; gap: 0.3rem; }
.sw { display: inline-block; width: 14px; height: 10px; border-radius: 2px; }
.sw.platen { background: rgb(196, 200, 206); }
.sw.paper { background: rgb(255, 252, 240); border: 1px solid var(--border-strong); }
.sw.window { border-left: 2px solid rgb(37, 99, 235); border-right: 2px solid rgb(37, 99, 235); background: rgb(255, 252, 240); }
.sw.cut { height: 0; border-top: 2px dashed rgb(220, 38, 38); border-radius: 0; }
</style>
