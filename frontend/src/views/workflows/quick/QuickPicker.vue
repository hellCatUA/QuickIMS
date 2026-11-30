<script setup>
// A choice in Quick scan (design F2): the type, category, status or location of devices, a parcel's tracking number, or
// the values the automatic name asks. Two uses:
// - the scanning screen's context chips (`count` given): choose, then "Change for all N" or "Only for new scans" (the
//   second has the focus) -> apply({value, all});
// - the review (no count): a tap on a choice is the answer (2 taps per device) -> pick(value).
// The category list: a search box, "Type default (…)", the type's own category and its sub-categories as "Suggested",
// then every category by path. A location is chosen with the location picker (scan its label, search or browse).
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import ScanField from '@/components/ScanField.vue'
import NameInputs from '@/components/fields/NameInputs.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { openLayer } from '@/lib/layers'
import { unitTypes } from '@/lib/receive/batch'
import { prepareScan } from '@/lib/scan/rules'
import { categoryPath, find, store } from '@/lib/store'

const props = defineProps({
  kind: { type: String, required: true }, // type | category | status | location | tracking | input
  modelValue: { type: [Number, String, Object, null], default: null },
  wf: { type: Object, required: true },
  typeId: { type: Number, default: null }, // the devices' type: suggested categories, the type default
  typeIds: { type: Array, default: null }, // input: the types whose asked values these are
  count: { type: Number, default: null }, // the scanning screen: rows "Change for all" changes
  title: { type: String, default: '' },
  allowLater: { type: Boolean, default: false }, // type: offer "Set later (per device)"
})
const emit = defineEmits(['pick', 'apply', 'close'])

const contextMode = computed(() => props.count !== null)
const value = ref(props.kind === 'input' ? { ...(props.modelValue || {}) } : props.modelValue ?? null)
const q = ref('')
const pickLoc = ref(props.kind === 'location' && props.count === null) // the review: straight to the location picker
const onlyNew = ref(null)

const titles = { type: 'Type', category: 'Category', status: 'Status', location: 'Location', tracking: 'Tracking number', input: 'Name prefix' }
const heading = computed(() => props.title || titles[props.kind] || '')
const type = computed(() => find.type(props.typeId))
const typeCategory = computed(() => (type.value?.category_id ? categoryPath(type.value.category_id) : ''))

const options = computed(() => {
  const term = q.value.trim().toLowerCase()
  const match = (label) => !term || label.toLowerCase().includes(term)
  if (props.kind === 'type') {
    const list = unitTypes(props.wf).map((t) => ({ value: t.id, label: t.name }))
    return [...(props.allowLater ? [{ value: null, label: 'Set later (per device)' }] : []), ...list].filter((x) => match(x.label))
  }
  if (props.kind === 'status') {
    const wfStatus = find.status(props.wf.options?.status_id)
    const first = { value: null, label: wfStatus ? `Workflow default (${wfStatus.name})` : 'Type default' }
    return [first, ...store.statuses.map((s) => ({ value: s.id, label: s.name }))].filter((x) => match(x.label))
  }
  if (props.kind === 'category') {
    const all = store.categories.map((c) => ({ value: c.id, label: categoryPath(c.id) })).sort((a, b) => a.label.localeCompare(b.label))
    const root = type.value?.category_id ?? null
    const under = (id) => {
      const seen = new Set()
      let c = find.category(id)
      while (c && !seen.has(c.id)) {
        if (c.id === root) return true
        seen.add(c.id)
        c = c.parent_id ? find.category(c.parent_id) : null
      }
      return false
    }
    const suggested = root ? all.filter((c) => under(c.value)) : []
    const out = [{ value: null, label: `Type default${typeCategory.value ? ` (${typeCategory.value})` : ''}` }]
    if (suggested.length && !term) out.push({ heading: 'Suggested' }, ...suggested.map((x) => ({ ...x, key: `s${x.value}` })), { heading: 'All categories' })
    return [...out.filter((x) => x.heading || match(x.label)), ...all.filter((x) => match(x.label))]
  }
  return []
})
const searchable = computed(() => props.kind === 'category' || (props.kind === 'type' && options.value.length > 8) || (props.kind === 'status' && store.statuses.length > 8))

function choose(v) {
  value.value = v
  if (!contextMode.value) emit('pick', v)
}
function apply(all) {
  emit('apply', { value: value.value, all })
}
function onLocation(loc) {
  pickLoc.value = false
  value.value = loc ? { id: loc.id, name: loc.name, path: loc.path || loc.full_path || loc.name } : null
  if (!contextMode.value) emit('pick', value.value)
}
const locText = computed(() => (props.kind === 'location' && value.value ? value.value.path || value.value.name : 'None'))

// The location picker (a dialog) opens over this sheet: Escape closes it first (lib/layers.js)
let releaseLoc = null
watch(pickLoc, (on) => {
  releaseLoc?.()
  releaseLoc = on ? openLayer(() => (contextMode.value ? (pickLoc.value = false) : emit('close'))) : null
}, { immediate: true })
onBeforeUnmount(() => releaseLoc?.())
onMounted(() => {
  if (contextMode.value) nextTick(() => onlyNew.value?.focus({ preventScroll: true }))
})
</script>

<template>
  <!-- the review's location: straight to the location picker -->
  <LocationPicker v-if="kind === 'location' && !contextMode && pickLoc" @pick="onLocation" @close="emit('close')" />
  <PopSheet v-else :title="heading" :width="420" testid="quick-picker" @close="emit('close')">
    <input v-if="searchable" v-model="q" type="search" class="qp-search" placeholder="Find" aria-label="Find" data-autofocus />
    <div v-if="kind === 'type' || kind === 'status' || kind === 'category'" class="qp-list" role="listbox">
      <template v-for="(o, i) in options" :key="o.key || (o.heading ? `h${i}` : `v${o.value}`)">
        <div v-if="o.heading" class="qp-group">{{ o.heading }}</div>
        <button v-else class="qp-opt" :class="{ on: o.value === value }" type="button" role="option" :aria-selected="o.value === value" @click="choose(o.value)">
          <span class="qp-label">{{ o.label }}</span>
          <Icon v-if="o.value === value" name="check" size="sm" />
        </button>
      </template>
      <p v-if="!options.length" class="muted small">Nothing matches “{{ q.trim() }}”.</p>
    </div>
    <div v-else-if="kind === 'location'" class="field mb0">
      <button class="btn qp-loc" type="button" data-testid="quick-picker-location" @click="pickLoc = true">
        <Icon name="map-marker" size="sm" /> <span class="truncate">{{ locText }}</span>
      </button>
      <span class="help">Scan the location label or choose…</span>
    </div>
    <div v-else-if="kind === 'tracking'" class="field mb0">
      <ScanField :model-value="value || ''" code-mode clearable placeholder="Scan the parcel's tracking label" @update:model-value="value = $event" @scan="(v) => (value = prepareScan(v).text)" />
    </div>
    <NameInputs v-else-if="kind === 'input'" v-model="value" :type-ids="typeIds" />

    <template v-if="contextMode" #foot>
      <button class="btn" type="button" data-testid="quick-change-all" @click="apply(true)">Change for all {{ count }}</button>
      <button ref="onlyNew" class="btn primary" type="button" data-testid="quick-change-new" @click="apply(false)">Only for new scans</button>
    </template>
    <LocationPicker v-if="pickLoc && contextMode" @pick="onLocation" @close="pickLoc = false" />
  </PopSheet>
</template>

<style scoped>
.qp-search { margin-bottom: 0.6rem; }
.qp-list { display: flex; flex-direction: column; min-width: 0; }
.qp-group { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); font-weight: 700; padding: 0.55rem 0.5rem 0.2rem; }
.qp-opt {
  display: flex; align-items: center; gap: 0.5rem; width: 100%; min-height: 48px; padding: 0.4rem 0.6rem; border: 0; border-radius: var(--radius-sm);
  background: transparent; color: var(--text); font: inherit; font-weight: 600; text-align: left; cursor: pointer;
}
.qp-opt:hover, .qp-opt:focus-visible { background: var(--bg-hover); }
.qp-opt.on { background: var(--accent-soft); color: var(--accent); }
.qp-label { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.qp-loc { width: 100%; justify-content: flex-start; min-height: 44px; }
</style>
