<script setup>
// Choose a field reference (design F3b): a button that shows the chosen field ("Category · Category short name").
// It opens a bottom sheet on phones (step 1: the sources as big buttons, step 2: the source's fields with a back
// arrow) and a two-column popover on wider screens (sources on the left, fields on the right). "Find a field"
// searches every source. Each field shows its label and a sample value (or its real value from `context`); paths
// are never shown. The sources come from the field catalog (lib/fields/catalog.js sourcesFor()).
//
//   <FieldPicker v-model="path" use="name" :type-id="typeId" />
//   <FieldPicker ref="adder" :button="false" use="label" @pick="add" />   then adder.open(anchorElement)
import { computed, nextTick, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import PopSheet from './PopSheet.vue'
import { describe, sourcesFor } from '@/lib/fields/catalog'
import { render } from '@/lib/fields/template'

const model = defineModel({ type: String, default: '' })
const props = defineProps({
  target: { type: String, default: 'item' }, // item | location | blank
  use: { type: String, default: 'label' }, // label | name | write (scan rules)
  typeId: { type: Number, default: null },
  categoryId: { type: Number, default: null },
  context: { type: Object, default: null }, // a template context: the fields show its values instead of samples
  allowIgnore: { type: Boolean, default: false }, // write: offer "Ignore (do not store)"
  placeholder: { type: String, default: 'Choose a field' },
  emptyLabel: { type: String, default: '' }, // offer "no field" with this text, e.g. "Automatic (the type's serial number field)"
  button: { type: Boolean, default: true }, // false: no button of its own - open() it from elsewhere
  title: { type: String, default: 'Choose a field' },
  disabled: { type: Boolean, default: false },
  id: { type: String, default: undefined },
})
const emit = defineEmits(['pick', 'close'])

const btn = ref(null)
const open = ref(false)
const anchor = ref(null)
const q = ref('')
const step = ref('sources') // phones: sources | fields
const active = ref('')
const search = ref(null)

const sources = computed(() => sourcesFor({ target: props.target, use: props.use, typeId: props.typeId, categoryId: props.categoryId })
  .filter((s) => s.id !== 'ignore' || (props.allowIgnore && props.use === 'write')))
const current = computed(() => (model.value ? describe(model.value, { target: props.target, typeId: props.typeId }) : null))
const shown = computed(() => {
  if (!model.value) return props.emptyLabel || ''
  const d = current.value
  if (!d) return model.value // a path the catalog does not know (an "Edit as text" token)
  return d.id === 'ignore' ? d.label : `${d.source} · ${d.label}`
})
const activeSource = computed(() => sources.value.find((s) => s.id === active.value) || sources.value[0] || null)

function valueOf(f) {
  if (!props.context) return f.sample ?? ''
  return render(`{{${f.path}}}`, props.context)
}
const term = computed(() => q.value.trim().toLowerCase())
const results = computed(() => {
  if (!term.value) return []
  const out = []
  for (const s of sources.value) {
    for (const f of s.fields) {
      if (f.label.toLowerCase().includes(term.value) || s.label.toLowerCase().includes(term.value)) out.push({ ...f, source: s })
    }
  }
  return out.slice(0, 60)
})
/** The fields of a source with a heading where the group changes (Fields: This type, Categories, ...). */
function rows(src) {
  const out = []
  let group = null
  for (const f of src?.fields || []) {
    if (f.group && f.group !== group) {
      group = f.group
      out.push({ heading: group, key: `h-${group}` })
    }
    out.push({ ...f, key: f.path })
  }
  return out
}

function show(el) {
  if (props.disabled) return
  anchor.value = el?.$el || el || btn.value
  q.value = ''
  const mine = model.value ? sources.value.find((s) => s.fields.some((f) => f.path === model.value)) : null
  active.value = mine?.id || sources.value[0]?.id || ''
  step.value = 'sources'
  open.value = true
}
function close() {
  if (!open.value) return
  open.value = false
  emit('close')
}
function pick(path) {
  model.value = path
  emit('pick', path)
  open.value = false
  emit('close')
}
function chooseSource(id) {
  active.value = id
  step.value = 'fields'
}
function onSearchEnter() {
  if (results.value.length) pick(results.value[0].path)
}
watch(q, () => {
  if (term.value) step.value = 'sources'
})

defineExpose({ open: show, close })
</script>

<template>
  <span class="fp">
    <button
      v-if="button"
      :id="id"
      ref="btn"
      class="btn fp-btn"
      type="button"
      :disabled="disabled"
      :aria-expanded="open"
      data-testid="field-picker"
      @click="show(btn)"
    >
      <Icon v-if="current" :name="current.icon" size="sm" />
      <span class="fp-shown" :class="{ muted: !model && !emptyLabel }">{{ shown || placeholder }}</span>
      <Icon name="chevron-down" size="sm" class="muted" />
    </button>
    <PopSheet v-if="open" :title="title" :anchor="anchor" :width="560" testid="field-picker-sheet" @close="close">
      <template #head>
        <button v-if="step === 'fields' && !term" class="btn ghost icon-only small fp-back" type="button" title="Back" @click="step = 'sources'"><Icon name="arrow-left" size="sm" /></button>
        <h3 class="ps-title" :class="{ 'fp-in-source': step === 'fields' && !term && activeSource }">
          <span class="fp-t-main">{{ title }}</span><span v-if="activeSource" class="fp-t-src">{{ activeSource.label }}</span>
        </h3>
      </template>
      <input
        ref="search"
        v-model="q"
        type="search"
        class="fp-search"
        placeholder="Find a field"
        aria-label="Find a field"
        data-autofocus
        autocomplete="off"
        @keydown.enter.prevent="onSearchEnter"
      />
      <button v-if="emptyLabel && !term" class="fp-field fp-empty" :class="{ on: !model }" type="button" @click="pick('')">
        <span class="fp-text">{{ emptyLabel }}</span>
        <Icon v-if="!model" name="check" size="sm" />
      </button>

      <!-- search: every source -->
      <div v-if="term" class="fp-list" data-testid="field-picker-results">
        <button v-for="f in results" :key="f.path" class="fp-field" :class="{ on: f.path === model }" type="button" @click="pick(f.path)">
          <Icon :name="f.source.icon" size="sm" class="muted" />
          <span class="fp-text">
            <span class="fp-label">{{ f.label }} <span class="muted">· {{ f.source.label }}</span></span>
            <span class="fp-value" :class="{ none: !valueOf(f) }">{{ valueOf(f) || 'empty' }}</span>
          </span>
          <Icon v-if="f.path === model" name="check" size="sm" />
        </button>
        <p v-if="!results.length" class="muted small fp-none">No field matches “{{ q.trim() }}”.</p>
      </div>

      <!-- sources, then fields -->
      <div v-else class="fp-cols" :class="{ fields: step === 'fields' }">
        <div class="fp-sources" role="list">
          <button
            v-for="s in sources"
            :key="s.id"
            class="fp-source"
            :class="{ on: activeSource && s.id === activeSource.id }"
            type="button"
            :data-source="s.id"
            @click="chooseSource(s.id)"
          >
            <Icon :name="s.icon" />
            <span class="fp-text">{{ s.label }}</span>
            <Icon name="chevron-right" size="sm" class="muted fp-chev" />
          </button>
        </div>
        <div class="fp-list" role="list">
          <template v-for="r in rows(activeSource)" :key="r.key">
            <div v-if="r.heading" class="fp-group">{{ r.heading }}</div>
            <button v-else class="fp-field" :class="{ on: r.path === model }" type="button" @click="pick(r.path)">
              <span class="fp-text">
                <span class="fp-label">{{ r.label }}</span>
                <span class="fp-value" :class="{ none: !valueOf(r) }">{{ valueOf(r) || 'empty' }}</span>
              </span>
              <Icon v-if="r.path === model" name="check" size="sm" />
            </button>
          </template>
        </div>
      </div>
    </PopSheet>
  </span>
</template>

<style scoped>
.fp { display: block; min-width: 0; }
.fp-btn { width: 100%; justify-content: flex-start; font-weight: 500; text-align: left; min-height: 40px; }
/* a long choice wraps to a second line instead of being cut off on a phone (e.g. "Automatic (the type's serial number
   field)"), and is cut only after two lines */
.fp-shown {
  flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; overflow: hidden;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2;
}
.fp-search { margin-bottom: 0.6rem; }
.fp-back { margin-left: -0.35rem; }
.fp-t-src { display: none; }
.fp-in-source .fp-t-main { display: none; }
.fp-in-source .fp-t-src { display: inline; }
.fp-cols { display: grid; grid-template-columns: 1fr; gap: 0.5rem; }
.fp-sources { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; }
.fp-cols.fields .fp-sources { display: none; }
.fp-cols:not(.fields) > .fp-list { display: none; }
.fp-source {
  display: flex; align-items: center; gap: 0.55rem; min-height: 56px; padding: 0.55rem 0.7rem; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--bg-elev); color: var(--text); font: inherit; font-weight: 600; text-align: left; cursor: pointer;
}
.fp-source:hover { background: var(--bg-hover); }
.fp-source .icon { color: var(--accent); }
.fp-chev { display: none; }
.fp-list { display: flex; flex-direction: column; min-width: 0; }
.fp-group { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); font-weight: 700; padding: 0.55rem 0.5rem 0.2rem; }
.fp-field {
  display: flex; align-items: center; gap: 0.55rem; width: 100%; min-height: 48px; padding: 0.4rem 0.55rem; border: 0; border-radius: var(--radius-sm);
  background: transparent; color: var(--text); font: inherit; text-align: left; cursor: pointer;
}
.fp-field:hover, .fp-field:focus-visible { background: var(--bg-hover); }
.fp-field.on { background: var(--accent-soft); }
.fp-field.on > .icon { color: var(--accent); }
.fp-empty { border: 1px dashed var(--border-strong); margin-bottom: 0.5rem; font-weight: 600; }
.fp-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.fp-label { font-weight: 600; overflow-wrap: anywhere; }
.fp-value { font-family: var(--mono); font-size: 0.8rem; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-value.none { font-family: var(--font); font-style: italic; }
.fp-none { padding: 0.5rem; margin: 0; }

/* wider screens: a two-column popover - the sources on the left, the fields of the chosen one on the right */
@media (min-width: 640px) {
  .fp-cols, .fp-cols.fields { grid-template-columns: 180px 1fr; align-items: start; }
  .fp-sources, .fp-cols.fields .fp-sources { display: flex; flex-direction: column; gap: 2px; position: sticky; top: 0; }
  .fp-cols:not(.fields) > .fp-list { display: flex; }
  .fp-source { min-height: 40px; border-color: transparent; font-weight: 600; padding: 0.4rem 0.55rem; }
  .fp-source.on { background: var(--accent-soft); color: var(--accent); }
  .fp-chev { display: inline-block; }
  .fp-field { min-height: 44px; }
  .fp-back { display: none; }
  .fp-in-source .fp-t-main { display: inline; }
  .fp-in-source .fp-t-src { display: none; }
}
</style>
