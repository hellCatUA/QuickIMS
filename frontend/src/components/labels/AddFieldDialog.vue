<script setup>
// "+ Field" of the label editor (design F4): pick a field (source -> field, never a {{…}} to type), show it as text, a
// QR code or a barcode, optionally with a text before it ("S/N "), and add it at a free spot. The field picker opens at
// once; Escape closes only the top-most sheet (lib/layers.js), so the editor underneath and its edits stay.
import { nextTick, onMounted, ref } from 'vue'
import FieldPicker from '@/components/fields/FieldPicker.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { BRACES_MESSAGE, withoutBraces } from '@/lib/fields/naming'
import { fieldElement } from '@/lib/labels/geom'

const props = defineProps({
  target: { type: String, default: 'item' }, // item | location | blank
  context: { type: Object, default: null }, // the preview's context: the picker shows its values
  width: { type: Number, required: true }, // the label, mm
  height: { type: Number, required: true },
  elements: { type: Array, default: () => [] }, // where the free spot is
})
const emit = defineEmits(['add', 'close'])

const SHOW = [['text', 'Text'], ['qr', 'QR code'], ['code128', 'Barcode']]
const path = ref('')
const show = ref('text')
const before = ref('')
const refused = ref(false)
const picker = ref(null)
const pickerWrap = ref(null)

function onBefore(e) {
  const r = withoutBraces(e.target.value, e.target.selectionStart)
  if (r.refused) {
    e.target.value = r.text
    e.target.setSelectionRange?.(r.caret, r.caret)
  }
  refused.value = r.refused
  before.value = r.text
}
function add() {
  if (!path.value) return
  const el = fieldElement(path.value, show.value, {
    W: props.width, H: props.height, elements: props.elements, before: show.value === 'text' ? before.value : '',
  })
  emit('add', el)
}
onMounted(() => nextTick(() => picker.value?.open(pickerWrap.value?.querySelector('button'))))
</script>

<template>
  <PopSheet title="Add a field to the label" :width="420" mode="auto" testid="add-field-dialog" @close="emit('close')">
    <div class="field">
      <label for="af-field">Field</label>
      <div ref="pickerWrap"><FieldPicker id="af-field" ref="picker" v-model="path" :target="target" use="label" :context="context" title="Add a field" /></div>
    </div>
    <div class="field">
      <span class="label">Show as</span>
      <div class="pill-toggle af-show" role="radiogroup" aria-label="Show as">
        <button v-for="[v, label] in SHOW" :key="v" type="button" role="radio" :aria-checked="show === v" :class="{ on: show === v }" :data-testid="`add-field-as-${v}`" @click="show = v">{{ label }}</button>
      </div>
    </div>
    <div v-if="show === 'text'" class="field">
      <label for="af-before">Text before <span class="muted small">(optional)</span></label>
      <input id="af-before" :value="before" maxlength="40" placeholder="e.g. S/N" autocomplete="off" spellcheck="false" data-testid="add-field-before" @input="onBefore" />
      <span v-if="refused" class="error">{{ BRACES_MESSAGE }}</span>
      <span v-else class="help">Printed only when the field has a value.</span>
    </div>
    <template #foot>
      <span class="spacer"></span>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="!path" data-testid="add-field-add" @click="add">Add</button>
    </template>
  </PopSheet>
</template>

<style scoped>
.af-show { align-self: flex-start; max-width: 100%; }
.af-show button { min-height: 40px; }
</style>
