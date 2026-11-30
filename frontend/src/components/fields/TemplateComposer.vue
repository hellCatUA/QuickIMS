<script setup>
// One editor for names and label texts (design §3.2.6): the template as chips and text boxes, so nobody has to type
// {{…}}. A field part is a chip (its source icon, its label, the small text before and after it, a lock on a "custom"
// part whose filters the chips cannot show); tapping it opens the Field options sheet (Text before/after, If empty,
// Letters, Required, ◀ ▶, Remove). A text part is an inline box that refuses {, } and |. `+ Field` opens the field
// picker, `+ Text` adds a text box, names also get `+ Ask when scanning` ({{input.prefix}}, at most 3). `Edit as text`
// shows the raw template with a live check line. Below: a one-line preview with the given context (else sample
// values) and, for names, a length counter. A template nobody touched is never rewritten (serialize keeps each
// untouched part's own text); an edited part is written in the canonical form.
//
//   <TemplateComposer v-model="type.name_template" v-model:inputs="type.naming.inputs" use="name" :type-id="type.id" />
//   <TemplateComposer v-model="element.text" use="label" target="item" />
import { computed, nextTick, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import FieldOptionsSheet from './FieldOptionsSheet.vue'
import FieldPicker from './FieldPicker.vue'
import { describe, SAMPLES } from '@/lib/fields/catalog'
import { sampleContext } from '@/lib/fields/context'
import { askedKeys, BRACES_MESSAGE, defaultQuestion, MAX_ASKED, nameFromContext, nextAskKey, sampleNameContext, withoutBraces } from '@/lib/fields/naming'
import { check, parse, render, serialize } from '@/lib/fields/template'
import { find, itemFields, store } from '@/lib/store'

const model = defineModel({ type: String, default: '' })
const inputs = defineModel('inputs', { type: Array, default: () => [] }) // names: [{key, label}] - the questions of the asked values
const props = defineProps({
  target: { type: String, default: 'item' }, // item | location | blank
  use: { type: String, default: 'label' }, // label | name
  typeId: { type: Number, default: null },
  categoryId: { type: Number, default: null },
  context: { type: Object, default: null }, // the preview's context; none: sample values
  maxLength: { type: Number, default: null }, // the counter; default 255 for names, none for labels
})

let seq = 0
const withIds = (list) => list.map((p) => ({ ...p, _id: ++seq }))
const parts = ref(withIds(parse(model.value)))
let mine = model.value ?? '' // the template this editor wrote last: no re-parse when it comes back
watch(model, (t) => {
  if ((t ?? '') === mine) return
  mine = t ?? ''
  parts.value = withIds(parse(mine))
})
function commit() {
  mine = serialize(parts.value)
  if (mine !== (model.value ?? '')) model.value = mine
}

const naming = computed(() => props.use === 'name')
const mode = computed(() => (naming.value ? 'name' : 'label'))
const limit = computed(() => props.maxLength ?? (naming.value ? 255 : 0))
const askedNow = computed(() => askedKeys(serialize(parts.value)))
const canAsk = computed(() => naming.value && nextAskKey(askedNow.value) !== null)

// ---- chips --------------------------------------------------------------------------------------------------------
const isAsked = (p) => /^input\./.test(p.path || '')
const keyOf = (p) => (p.path || '').slice('input.'.length)
function questionOf(key) {
  const hit = (inputs.value || []).find((i) => i.key === key)
  return hit?.label || defaultQuestion(key)
}
function chipOf(p) {
  if (isAsked(p)) return { icon: 'barcode-scan', label: questionOf(keyOf(p)), source: 'Asked when scanning' }
  const d = describe(p.path, { target: props.target, typeId: props.typeId })
  if (!d) return { icon: 'lock', label: p.path, source: 'Custom' }
  return { icon: d.icon, label: d.label, source: d.source, unknown: !!d.unknown }
}
const show = (s) => String(s).replace(/ /g, '\u00a0') // a space before or after a field stays visible on the chip

// ---- text parts -----------------------------------------------------------------------------------------------------
const refused = ref(false)
const textBoxes = ref({})
function setTextBox(id, el) {
  if (el) textBoxes.value[id] = el
  else delete textBoxes.value[id]
}
function onText(p, e) {
  const el = e.target
  const r = withoutBraces(el.value, el.selectionStart)
  if (r.refused) {
    el.value = r.text
    el.setSelectionRange?.(r.caret, r.caret)
  }
  refused.value = r.refused
  p.text = r.text
  commit()
}
function tidy() {
  // no empty text boxes, and no two text parts side by side
  const out = []
  for (const p of parts.value) {
    if (p.kind === 'text' && !p.text) continue
    const last = out[out.length - 1]
    if (p.kind === 'text' && last?.kind === 'text') last.text += p.text
    else out.push(p)
  }
  parts.value = out
}
function onTextBlur() {
  refused.value = false
  if (parts.value.some((p, i) => (p.kind === 'text' && !p.text) || (p.kind === 'text' && parts.value[i + 1]?.kind === 'text'))) {
    tidy()
    commit()
  }
}
const widthOf = (p) => `${Math.min(Math.max(...String(p.text || '').split('\n').map((l) => l.length + 1), 3), 40)}ch`

// ---- adding -----------------------------------------------------------------------------------------------------------
const adder = ref(null)
const addFieldBtn = ref(null)
function newField(path, extra = {}) {
  return { kind: 'field', path, or: null, case: '', required: false, before: '', after: '', raw: '', custom: false, _id: ++seq, ...extra }
}
function needsSpace() {
  const last = parts.value[parts.value.length - 1]
  if (!last) return false
  return last.kind === 'field' || !/\s$/.test(last.text)
}
function addField(path) {
  if (!path) return
  parts.value.push(newField(path, needsSpace() ? { before: ' ' } : {}))
  commit()
}
async function addText() {
  let last = parts.value[parts.value.length - 1]
  if (last?.kind !== 'text') {
    last = { kind: 'text', text: '', _id: ++seq }
    parts.value.push(last)
  }
  await nextTick()
  const el = textBoxes.value[last._id]
  if (el) {
    el.focus()
    el.setSelectionRange?.(el.value.length, el.value.length)
  }
}
async function addAsked(e) {
  const key = nextAskKey(askedNow.value)
  if (!key) return
  const part = newField(`input.${key}`, { after: '-' })
  parts.value.push(part)
  if (!(inputs.value || []).some((i) => i.key === key)) inputs.value = [...(inputs.value || []), { key, label: defaultQuestion(key) }]
  commit()
  await nextTick()
  openOptions(part, e?.currentTarget || null)
}

// ---- the Field options sheet ---------------------------------------------------------------------------------------
const editing = ref(null) // {id, anchor}
const chipEls = ref({})
function setChip(id, el) {
  if (el) chipEls.value[id] = el
  else delete chipEls.value[id]
}
const editIndex = computed(() => (editing.value ? parts.value.findIndex((p) => p._id === editing.value.id) : -1))
const editPart = computed(() => (editIndex.value >= 0 ? parts.value[editIndex.value] : null))
const fieldIds = computed(() => parts.value.filter((p) => p.kind === 'field').map((p) => p._id))
function openOptions(p, anchor) {
  if (p.custom) {
    rawOpen.value = true
    customNote.value = true
    nextTick(() => rawInput.value?.focus())
    return
  }
  editing.value = { id: p._id, anchor: chipEls.value[p._id] || anchor }
}
function updatePart(next) {
  const i = editIndex.value
  if (i < 0) return
  parts.value[i] = { ...next, _id: parts.value[i]._id }
  commit()
}
function updateQuestion(label) {
  const key = keyOf(editPart.value)
  const list = [...(inputs.value || [])]
  const i = list.findIndex((x) => x.key === key)
  const clean = String(label).slice(0, 60)
  if (i >= 0) list[i] = { ...list[i], label: clean }
  else list.push({ key, label: clean })
  inputs.value = list
}
function movePart(dir) {
  // ◀ ▶ move a chip past the next chip (text parts stay where they are between chips)
  const ids = fieldIds.value
  const at = ids.indexOf(editing.value.id)
  const other = ids[at + dir]
  if (other === undefined) return
  const i = parts.value.findIndex((p) => p._id === editing.value.id)
  const j = parts.value.findIndex((p) => p._id === other)
  const list = [...parts.value]
  ;[list[i], list[j]] = [list[j], list[i]]
  parts.value = list
  commit()
  nextTick(() => {
    if (editing.value) editing.value = { ...editing.value, anchor: chipEls.value[editing.value.id] || editing.value.anchor }
  })
}
function removePart() {
  const p = editPart.value
  if (!p) return
  parts.value = parts.value.filter((x) => x._id !== p._id)
  editing.value = null
  tidy()
  commit()
  if (isAsked(p)) {
    const key = keyOf(p)
    if (!askedNow.value.includes(key)) inputs.value = (inputs.value || []).filter((i) => i.key !== key)
  }
}

// ---- Edit as text ---------------------------------------------------------------------------------------------------
const rawOpen = ref(false)
const rawInput = ref(null)
const customNote = ref(false)
const hasCustom = computed(() => parts.value.some((p) => p.kind === 'field' && p.custom))
const text = computed(() => model.value ?? '')
const problems = computed(() => check(text.value, { mode: mode.value }))
function onRaw(e) {
  // a name is one line: a line break (pasted) becomes a space; a label text keeps its line breaks
  const t = naming.value ? e.target.value.replace(/\r\n|\r|\n/g, ' ') : e.target.value
  if (t !== e.target.value) e.target.value = t
  mine = t
  parts.value = withIds(parse(t))
  model.value = t
}

// ---- preview -----------------------------------------------------------------------------------------------------------
const typeName = computed(() => find.type(props.typeId)?.name || '')
const sample = computed(() => {
  if (props.context) return props.context
  // the values this template asks (not only the stored rule's) show as LOT7
  if (naming.value) return sampleNameContext(props.typeId, { categoryId: props.categoryId, input: Object.fromEntries(askedNow.value.map((k) => [k, SAMPLES.input])) })
  if (props.target === 'location') return sampleContext('location', { fields: store.locationTypes.flatMap((t) => t.fields || []) })
  if (props.target === 'blank') return sampleContext('blank')
  return sampleContext('item', { fields: props.typeId ? itemFields(props.typeId, props.categoryId) : [] })
})
const preview = computed(() => {
  const t = text.value
  if (naming.value) return t.trim() ? nameFromContext(t, sample.value, typeName.value) : { name: typeName.value, fallback: true, emptyRequired: '' }
  return { name: render(t, sample.value, { mode: 'label' }), fallback: false }
})
const length = computed(() => text.value.length)
</script>

<template>
  <div class="tc" data-testid="template-composer">
    <div class="tc-parts" :class="{ empty: !parts.length }">
      <template v-for="p in parts" :key="p._id">
        <component
          :is="p.text.includes('\n') ? 'textarea' : 'input'"
          v-if="p.kind === 'text'"
          :ref="(el) => setTextBox(p._id, el)"
          class="tc-text"
          :rows="p.text.split('\n').length"
          :value="p.text"
          :style="{ width: widthOf(p) }"
          :title="p.text && !p.text.trim() ? 'Text: spaces' : undefined"
          aria-label="Text"
          spellcheck="false"
          autocomplete="off"
          @input="onText(p, $event)"
          @blur="onTextBlur"
        />
        <button
          v-else
          :ref="(el) => setChip(p._id, el)"
          class="tc-chip"
          :class="{ custom: p.custom, asked: isAsked(p), unknown: chipOf(p).unknown, open: editing && editing.id === p._id }"
          type="button"
          :title="p.custom ? 'This part can be changed only as text' : `${chipOf(p).source} · ${chipOf(p).label}`"
          :data-path="p.path"
          @click="openOptions(p, $event.currentTarget)"
        >
          <span v-if="p.before" class="tc-aff">{{ show(p.before) }}</span>
          <Icon :name="chipOf(p).icon" size="sm" class="tc-icon" />
          <span class="tc-label">{{ chipOf(p).label }}</span>
          <span v-if="p.case === 'upper'" class="tc-flag" title="UPPERCASE">AB</span>
          <span v-else-if="p.case === 'lower'" class="tc-flag" title="lowercase">ab</span>
          <span v-if="p.required" class="tc-flag" title="Required">*</span>
          <Icon v-if="p.custom" name="lock" size="sm" class="tc-lock" />
          <span v-if="p.after" class="tc-aff">{{ show(p.after) }}</span>
        </button>
      </template>
      <span v-if="!parts.length" class="muted small tc-empty">Nothing yet – add a field or a text.</span>
    </div>
    <p v-if="refused" class="error small tc-msg">{{ BRACES_MESSAGE }}</p>

    <div class="btn-row tc-add">
      <button ref="addFieldBtn" class="btn small" type="button" data-testid="composer-add-field" @click="adder.open(addFieldBtn)"><Icon name="plus" size="sm" /> Field</button>
      <button class="btn small" type="button" data-testid="composer-add-text" @click="addText"><Icon name="plus" size="sm" /> Text</button>
      <button
        v-if="naming"
        class="btn small"
        type="button"
        data-testid="composer-add-asked"
        :disabled="!canAsk"
        :title="canAsk ? '' : `At most ${MAX_ASKED} values can be asked when scanning`"
        @click="addAsked"
      >
        <Icon name="plus" size="sm" /> Ask when scanning
      </button>
      <span class="spacer"></span>
      <button class="btn ghost small tc-raw-toggle" type="button" :aria-expanded="rawOpen" data-testid="composer-edit-as-text" @click="rawOpen = !rawOpen">
        <Icon :name="rawOpen ? 'chevron-down' : 'chevron-right'" size="sm" /> Edit as text
      </button>
    </div>
    <FieldPicker ref="adder" :button="false" :target="target" :use="use" :type-id="typeId" :category-id="categoryId" :context="context" title="Add a field" @pick="addField" />

    <div v-if="rawOpen" class="tc-raw">
      <p v-if="hasCustom && customNote" class="small muted mb0 tc-custom-note"><Icon name="lock" size="sm" /> A part with a lock can be changed only here.</p>
      <textarea
        ref="rawInput"
        class="mono"
        rows="2"
        :value="text"
        spellcheck="false"
        autocomplete="off"
        aria-label="Template as text"
        data-testid="composer-raw"
        @keydown.enter="naming && $event.preventDefault()"
        @input="onRaw"
      ></textarea>
      <p class="small mb0 tc-check" :class="problems.length ? 'error' : 'ok'" data-testid="composer-check">
        <template v-if="problems.length">{{ problems.join(' · ') }}</template>
        <template v-else>OK</template>
      </p>
    </div>

    <div class="tc-preview" :class="{ name: naming }" data-testid="composer-preview">
      <span class="tc-preview-label">Preview:</span>
      <span class="tc-preview-value" :class="{ none: !preview.name }">{{ preview.name || 'empty' }}</span>
      <span v-if="naming && preview.fallback && preview.name" class="muted small">(the type name)</span>
    </div>
    <p v-if="limit" class="tiny muted mb0 tc-count" :class="{ over: length > limit }" data-testid="composer-count">{{ length }} of {{ limit }} characters</p>

    <FieldOptionsSheet
      v-if="editPart"
      :part="editPart"
      :question="isAsked(editPart) ? questionOf(keyOf(editPart)) : ''"
      :target="target"
      :use="use"
      :type-id="typeId"
      :category-id="categoryId"
      :context="context"
      :index="fieldIds.indexOf(editPart._id)"
      :count="fieldIds.length"
      :anchor="editing.anchor"
      @update:part="updatePart"
      @update:question="updateQuestion"
      @move="movePart"
      @remove="removePart"
      @close="editing = null"
    />
  </div>
</template>

<style scoped>
.tc { min-width: 0; }
.tc-parts {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; min-height: 48px; padding: 0.4rem;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--bg-elev);
}
.tc-chip {
  display: inline-flex; align-items: center; gap: 0.3rem; max-width: 100%; min-height: 36px; padding: 0.2rem 0.6rem;
  border: 1px solid var(--accent); border-radius: 999px; background: var(--accent-soft); color: var(--text);
  font: inherit; font-weight: 600; font-size: 0.9rem; cursor: pointer;
}
.tc-chip:hover { filter: brightness(0.97); }
.tc-chip.open { outline: 2px solid var(--accent); outline-offset: 1px; }
.tc-chip.asked { border-style: dashed; }
.tc-chip.custom, .tc-chip.unknown { border-color: var(--border-strong); background: var(--bg-sunken); }
.tc-chip.unknown .tc-label { text-decoration: underline dotted; }
.tc-icon { color: var(--accent); }
.tc-chip.custom .tc-icon { color: var(--text-muted); }
.tc-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.tc-aff {
  font-family: var(--mono); font-size: 0.78rem; font-weight: 500; color: var(--text-muted); background: var(--bg-elev);
  border-radius: 4px; padding: 0 0.25rem; white-space: pre; min-width: 0.6rem;
}
.tc-flag { font-size: 0.7rem; font-weight: 800; color: var(--accent); }
.tc-lock { color: var(--text-muted); }
.tc-text {
  min-height: 36px; resize: none; line-height: 1.3; padding: 0.2rem 0.4rem; border: 1px dashed var(--border-strong); border-radius: 6px; background: transparent;
  font-family: var(--mono); font-size: 0.9rem; max-width: 100%; min-width: 3ch; width: auto;
}
.tc-empty { padding: 0 0.3rem; }
.tc-msg { margin: 0.3rem 0 0; }
.tc-add { margin-top: 0.5rem; }
.tc-raw-toggle { padding-left: 0.3rem; padding-right: 0.3rem; }
.tc-raw { margin-top: 0.5rem; display: flex; flex-direction: column; gap: 0.3rem; }
.tc-raw textarea.mono { font-family: var(--mono); font-size: 0.88rem; min-height: 0; resize: vertical; word-break: break-all; }
.tc-check.ok { color: var(--success); }
.tc-check.error { color: var(--danger); overflow-wrap: anywhere; }
.tc-custom-note { display: flex; align-items: center; gap: 0.3rem; }
.tc-preview { display: flex; align-items: baseline; gap: 0.45rem; flex-wrap: wrap; margin-top: 0.6rem; min-width: 0; }
.tc-preview-label { font-size: 0.85rem; color: var(--text-muted); font-weight: 600; }
.tc-preview-value { font-family: var(--mono); overflow-wrap: anywhere; min-width: 0; }
.tc-preview.name .tc-preview-value { font-size: 1.15rem; font-weight: 700; }
.tc-preview-value.none { font-family: var(--font); font-style: italic; color: var(--text-muted); font-size: 0.9rem; font-weight: 400; }
.tc-count { margin-top: 0.2rem; }
.tc-count.over { color: var(--danger); font-weight: 700; }
</style>
