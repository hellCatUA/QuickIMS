<script setup>
// The options of one field chip of the TemplateComposer (design F1 "Field options sheet"): which field, the text
// before and after it (printed only with a value), what to use when it is empty, its letters, Required (names) or
// "Hide this text when the field is empty" (labels), the newest code of a kind (code chips on labels), and moving
// or removing the part. An "Ask when scanning" chip ({{input.<key>}}) has its question and the text after it.
// Every change is applied at once (update:part, update:question); Done, Escape or a tap outside close it.
// A bottom sheet on phones, a popover at the chip on wider screens.
import { computed, ref } from 'vue'
import FieldPicker from './FieldPicker.vue'
import PopSheet from './PopSheet.vue'
import { describe } from '@/lib/fields/catalog'
import { BRACES_MESSAGE, defaultQuestion, MAX_QUESTION, withoutBraces } from '@/lib/fields/naming'

const props = defineProps({
  part: { type: Object, required: true }, // a field part of lib/fields/template.js parse()
  question: { type: String, default: '' }, // an "Ask when scanning" chip: its question
  target: { type: String, default: 'item' },
  use: { type: String, default: 'label' }, // label | name
  typeId: { type: Number, default: null },
  categoryId: { type: Number, default: null },
  context: { type: Object, default: null },
  index: { type: Number, default: 0 }, // the part's place, for ◀ ▶
  count: { type: Number, default: 1 },
  anchor: { type: Object, default: null }, // the chip
})
const emit = defineEmits(['update:part', 'update:question', 'move', 'remove', 'close'])

const refused = ref('') // the input that refused a character, for its message

const asked = computed(() => /^input\./.test(props.part.path || ''))
const codeChip = computed(() => /^ident(_new)?\./.test(props.part.path || ''))
const newest = computed(() => /^ident_new\./.test(props.part.path || ''))
const title = computed(() => {
  if (asked.value) return props.question || defaultQuestion(props.part.path.slice('input.'.length))
  return describe(props.part.path, { target: props.target, typeId: props.typeId })?.label || props.part.path
})
const fallbackKind = computed(() => (props.part.or ? (typeof props.part.or.path === 'string' ? 'field' : 'text') : 'none'))

function set(patch) {
  emit('update:part', { ...props.part, ...patch })
}
/** A text input that becomes template text: {, } and | are refused (removed, with a message under it). */
function text(name, e, apply) {
  const el = e.target
  const r = withoutBraces(el.value, el.selectionStart)
  if (r.refused) {
    el.value = r.text
    el.setSelectionRange?.(r.caret, r.caret)
    refused.value = name
  } else if (refused.value === name) refused.value = ''
  apply(r.text)
}
function setFallback(kind) {
  if (kind === 'none') set({ or: null })
  else if (kind === 'field') set({ or: { path: typeof props.part.or?.path === 'string' ? props.part.or.path : '' } })
  else set({ or: { text: typeof props.part.or?.text === 'string' ? props.part.or.text : '' } })
}
function setNewest(on) {
  const kind = props.part.path.replace(/^ident(_new)?\./, '')
  set({ path: `${on ? 'ident_new' : 'ident'}.${kind}` })
}
</script>

<template>
  <PopSheet :title="title" :anchor="anchor" :width="400" testid="field-options" @close="emit('close')">
    <template v-if="asked">
      <div class="field">
        <label for="fo-question">Question</label>
        <input id="fo-question" :value="question" :maxlength="MAX_QUESTION" placeholder="Name prefix" data-autofocus @input="emit('update:question', $event.target.value)" />
        <span class="help">Asked once per batch in Receive and per item in the item form; never filled in by itself.</span>
      </div>
      <div class="field">
        <label for="fo-after">Text after</label>
        <input id="fo-after" :value="part.after" class="mono" maxlength="20" @input="text('after', $event, (v) => set({ after: v }))" />
        <span v-if="refused === 'after'" class="error">{{ BRACES_MESSAGE }}</span>
        <span v-else class="help">Printed only when a value is entered, e.g. “-” between the prefix and the serial number.</span>
      </div>
    </template>

    <template v-else>
      <div class="field">
        <label for="fo-field">Field</label>
        <FieldPicker id="fo-field" :model-value="part.path" :target="target" :use="use" :type-id="typeId" :category-id="categoryId" :context="context" @update:model-value="(p) => p && set({ path: p })" />
      </div>
      <div class="fo-two">
        <div class="field">
          <label for="fo-before">Text before</label>
          <input id="fo-before" :value="part.before" class="mono" maxlength="40" @input="text('before', $event, (v) => set({ before: v }))" />
          <span v-if="refused === 'before'" class="error">{{ BRACES_MESSAGE }}</span>
          <span v-else class="help">Printed only when the field has a value</span>
        </div>
        <div class="field">
          <label for="fo-after">Text after</label>
          <input id="fo-after" :value="part.after" class="mono" maxlength="40" @input="text('after', $event, (v) => set({ after: v }))" />
          <span v-if="refused === 'after'" class="error">{{ BRACES_MESSAGE }}</span>
        </div>
      </div>
      <div class="field">
        <label for="fo-or">If empty, use</label>
        <select id="fo-or" :value="fallbackKind" @change="setFallback($event.target.value)">
          <option value="none">Nothing</option>
          <option value="field">Another field…</option>
          <option value="text">This text…</option>
        </select>
        <FieldPicker
          v-if="fallbackKind === 'field'"
          class="mt-s"
          :model-value="part.or.path"
          :target="target"
          :use="use"
          :type-id="typeId"
          :category-id="categoryId"
          :context="context"
          @update:model-value="(p) => set({ or: { path: p } })"
        />
        <template v-else-if="fallbackKind === 'text'">
          <input class="mt-s" :value="part.or.text" maxlength="40" placeholder="e.g. WH1" aria-label="Text to use when the field is empty" @input="text('or', $event, (v) => set({ or: { text: v } }))" />
          <span v-if="refused === 'or'" class="error">{{ BRACES_MESSAGE }}</span>
        </template>
      </div>
      <div class="field">
        <span class="label">Letters</span>
        <div class="pill-toggle fo-pills" role="group" aria-label="Letters">
          <button type="button" :class="{ on: !part.case }" @click="set({ case: '' })">As is</button>
          <button type="button" :class="{ on: part.case === 'upper' }" @click="set({ case: 'upper' })">UPPERCASE</button>
          <button type="button" :class="{ on: part.case === 'lower' }" @click="set({ case: 'lower' })">lowercase</button>
        </div>
      </div>
      <label class="check fo-check">
        <input type="checkbox" :checked="part.required" @change="set({ required: $event.target.checked })" />
        <span>{{ use === 'name' ? 'Required – without it, use the type name' : 'Hide this text when the field is empty' }}</span>
      </label>
      <label v-if="codeChip && use !== 'name'" class="check fo-check">
        <input type="checkbox" :checked="newest" @change="setNewest($event.target.checked)" />
        <span>Use the newest code of this kind</span>
      </label>
    </template>

    <template #foot>
      <button class="btn icon-only" type="button" title="Move left" aria-label="Move left" :disabled="index <= 0" @click="emit('move', -1)">◀</button>
      <button class="btn icon-only" type="button" title="Move right" aria-label="Move right" :disabled="index >= count - 1" @click="emit('move', 1)">▶</button>
      <button class="btn danger" type="button" data-testid="field-options-remove" @click="emit('remove')">Remove</button>
      <span class="spacer"></span>
      <button class="btn primary" type="button" data-testid="field-options-done" @click="emit('close')">Done</button>
    </template>
  </PopSheet>
</template>

<style scoped>
.fo-two { display: grid; grid-template-columns: 1fr 1fr; gap: 0 0.75rem; }
.fo-pills { display: flex; width: 100%; }
.fo-pills button { flex: 1; min-height: 40px; padding: 0.4rem 0.3rem; }
.fo-check { display: flex; align-items: flex-start; margin: 0 0 0.6rem; min-height: 32px; }
.fo-check input { margin-top: 2px; flex-shrink: 0; }
.mt-s { margin-top: 0.4rem; }
input.mono { font-family: var(--mono); }
</style>
