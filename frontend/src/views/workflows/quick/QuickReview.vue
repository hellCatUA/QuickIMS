<script setup>
// Quick scan, screen Q3 (design F2): review every device before anything is created. A summary and filters (All, Ready,
// Attention, Skipped), the check with QuickIMS, a card per device on phones (its category chip changes the category in 2
// taps; type, status and location chips likewise; the card opens the row editor) and a table on desktops (inline
// selects). "Select" changes many devices at once (one undo step each; the selection never decides what is created).
// Confirm creates the devices that are not skipped, once none of them has a blocking problem.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import FieldPicker from '@/components/fields/FieldPicker.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { keyValue, refLabel, refShort, rowChip, rowProblems, rowTitle, unitTypes } from '@/lib/receive/batch'
import { categoryPath, find, store } from '@/lib/store'
import { vLiftToasts } from '@/lib/ui'
import QuickPicker from './QuickPicker.vue'

const props = defineProps({
  batch: { type: Object, required: true },
  wf: { type: Object, required: true },
  admin: { type: Boolean, default: false },
  stats: { type: Object, required: true },
  nameOf: { type: Function, required: true },
  checkText: { type: String, default: '' },
  checking: { type: Boolean, default: false },
  flash: { type: Object, default: null },
})
const emit = defineEmits(['back', 'confirm', 'edit', 'set', 'set-value', 'remove', 'check', 'undo'])

const o = computed(() => props.wf.options)
const filter = ref('all')
const selecting = ref(false)
const selected = ref(new Set())
const picker = ref(null) // {kind, keys, value, typeId}
const setField = ref(null) // {path, value}
const types = computed(() => unitTypes(props.wf))
// The table's category select is narrow: its options name the category first, then where it sits ("Wi-Fi (Network)"), so
// the cut-off text still tells two sub-categories apart; the list stays sorted by path and the full path is the title.
const categories = computed(() => store.categories
  .map((c) => ({ id: c.id, path: categoryPath(c.id), label: c.parent_id ? `${c.name} (${categoryPath(c.parent_id)})` : c.name }))
  .sort((a, b) => a.path.localeCompare(b.path)))

const WIDE = '(min-width: 960px)'
const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(WIDE) : null
const wide = ref(!!media?.matches)
const onMedia = (e) => (wide.value = e.matches)
onMounted(() => media?.addEventListener?.('change', onMedia))
onBeforeUnmount(() => media?.removeEventListener?.('change', onMedia))

const problems = computed(() => new Map(props.batch.rows.map((r) => [r.key, rowProblems(r, props.wf, { admin: props.admin })])))
const kindOf = (r) => {
  const p = problems.value.get(r.key)
  if (p.skipped) return 'skipped'
  return p.blocking.length || p.warnings.length ? 'attention' : 'ready'
}
const shown = computed(() => props.batch.rows.filter((r) => filter.value === 'all' || kindOf(r) === filter.value))
const pills = computed(() => [
  { id: 'all', label: `All ${props.stats.total}` },
  { id: 'ready', label: `Ready ${props.stats.ready}` },
  { id: 'attention', label: `Attention ${props.stats.attention}` },
  { id: 'skipped', label: `Skipped ${props.stats.skipped}` },
])
const confirmText = computed(() => {
  if (props.stats.blocked) return `Fix ${props.stats.blocked} ${props.stats.blocked === 1 ? 'device' : 'devices'} first`
  return `Confirm ${props.stats.create} ${props.stats.create === 1 ? 'device' : 'devices'}`
})

const keyLabel = computed(() => refLabel(props.batch.rows[0]?.key_ref || 'ident.serial', props.batch.rows[0]?.type_id ?? null))
const typeName = (r) => find.type(r.type_id)?.name || 'Type needed'
function categoryName(r) {
  const id = r.category_id ?? find.type(r.type_id)?.category_id ?? null
  return id ? find.category(id)?.name || categoryPath(id) : 'No category'
}
const statusName = (r) => find.status(r.status_id ?? o.value.status_id)?.name || 'Default status'
const locationName = (r) => r.location?.name || 'No location'
function codes(r) {
  return Object.entries(r.values || {})
    .filter(([ref, v]) => ref !== r.key_ref && v !== '' && v !== null && v !== undefined)
    .map(([ref, v]) => ({ ref, text: `${refShort(ref, r.type_id)} ${v}` }))
}

// ---- choices: one row's chip, or the selected rows -----------------------------------------------------------------
function openPicker(kind, keys) {
  const first = props.batch.rows.find((x) => x.key === keys[0])
  const value = !first ? null : kind === 'type' ? first.type_id : kind === 'category' ? first.category_id : kind === 'status' ? first.status_id : first.location
  picker.value = { kind, keys, value, typeId: first?.type_id ?? null }
}
const KEYS = { type: 'type_id', category: 'category_id', status: 'status_id', location: 'location' }
const LABELS = { type: 'Type', category: 'Category', status: 'Status', location: 'Location' }
function onPick(v) {
  const p = picker.value
  picker.value = null
  const n = p.keys.length
  emit('set', { keys: p.keys, key: KEYS[p.kind], value: v, label: n > 1 ? `${LABELS[p.kind]} for ${n} devices` : `${LABELS[p.kind]} of #${props.batch.rows.find((x) => x.key === p.keys[0])?.n}` })
}
function inline(r, kind, raw) {
  const value = raw === '' ? null : Number(raw)
  emit('set', { keys: [r.key], key: KEYS[kind], value, label: `${LABELS[kind]} of #${r.n}` })
}

// ---- Select mode ---------------------------------------------------------------------------------------------------
const selKeys = computed(() => props.batch.rows.filter((r) => selected.value.has(r.key)).map((r) => r.key))
function toggleSelecting() {
  selecting.value = !selecting.value
  selected.value = new Set()
}
function toggle(r) {
  const next = new Set(selected.value)
  next.has(r.key) ? next.delete(r.key) : next.add(r.key)
  selected.value = next
}
function selectAll() {
  selected.value = selKeys.value.length === shown.value.length ? new Set() : new Set(shown.value.map((r) => r.key))
}
function bulk(kind) {
  if (!selKeys.value.length) return
  if (kind === 'field') setField.value = { path: '', value: '' }
  else if (kind === 'remove') {
    emit('remove', selKeys.value)
    selected.value = new Set()
  } else openPicker(kind, selKeys.value)
}
function applyField() {
  const f = setField.value
  setField.value = null
  if (f.path) emit('set-value', { keys: selKeys.value, ref: f.path, value: f.value })
}
const fieldTypeId = computed(() => props.batch.rows.find((r) => selected.value.has(r.key))?.type_id ?? null)

function onRowClick(r) {
  if (selecting.value) toggle(r)
  else emit('edit', r.key)
}
function onConfirm() {
  if (props.stats.blocked) {
    const first = props.batch.rows.find((r) => !problems.value.get(r.key).skipped && problems.value.get(r.key).blocking.length)
    filter.value = 'all'
    if (first) requestAnimationFrame(() => document.querySelector(`[data-review-row="${first.key}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
    return
  }
  emit('confirm')
}
</script>

<template>
  <div class="qreview" data-testid="quick-review-list">
    <div class="qr-head">
      <h2 class="mb0">Review {{ stats.total }} {{ stats.total === 1 ? 'device' : 'devices' }}</h2>
      <p class="small muted mb0" data-testid="quick-summary">
        {{ stats.ready }} ready · {{ stats.attention }} need attention · {{ stats.skipped }} skipped<template v-if="stats.repeats"> · {{ stats.repeats }} {{ stats.repeats === 1 ? 'repeat' : 'repeats' }} ignored</template>
      </p>
    </div>
    <div class="qr-tools">
      <div class="qr-pills" role="group" aria-label="Show">
        <button v-for="p in pills" :key="p.id" class="chip qr-pill" :class="{ on: filter === p.id }" type="button" :data-filter="p.id" @click="filter = p.id">{{ p.label }}</button>
      </div>
      <div class="qr-check small" data-testid="quick-check">
        <span class="muted">{{ checkText }}</span>
        <button class="btn ghost small" type="button" :disabled="checking" @click="emit('check')"><Icon name="refresh" size="sm" :class="{ spin: checking }" /> Check again</button>
      </div>
      <div class="btn-row">
        <button class="btn small" type="button" :class="{ primary: selecting }" data-testid="quick-select" @click="toggleSelecting"><Icon name="checkbox-marked" size="sm" /> {{ selecting ? 'Done selecting' : 'Select' }}</button>
        <button class="btn small" type="button" :disabled="!batch.undo.length" data-testid="quick-review-undo" @click="emit('undo')"><Icon name="undo" size="sm" /> Undo</button>
      </div>
    </div>
    <div v-if="selecting" class="qr-selbar" data-testid="quick-selbar">
      <span class="small strong">{{ selKeys.length }} selected</span>
      <button class="btn small" type="button" :disabled="!selKeys.length" @click="bulk('category')">Category…</button>
      <button class="btn small" type="button" :disabled="!selKeys.length" @click="bulk('type')">Type…</button>
      <button class="btn small" type="button" :disabled="!selKeys.length" @click="bulk('status')">Status…</button>
      <button v-if="o.location.mode !== 'none' && o.location.mode !== 'fixed'" class="btn small" type="button" :disabled="!selKeys.length" @click="bulk('location')">Location…</button>
      <button class="btn small" type="button" :disabled="!selKeys.length" @click="bulk('field')">Set field…</button>
      <button class="btn small danger" type="button" :disabled="!selKeys.length" @click="bulk('remove')">Remove</button>
      <button class="btn small" type="button" @click="selectAll">Select all</button>
    </div>

    <!-- desktop: a table -->
    <div v-if="wide" class="card flush qr-table-card">
      <div class="table-wrap">
        <table class="table qr-table">
          <thead>
            <tr>
              <th v-if="selecting"></th>
              <th>#</th><th>{{ keyLabel }}</th><th>Name</th><th>Type</th><th>Category</th><th>Status</th><th v-if="o.location.mode !== 'none'">Location</th><th>State</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in shown" :key="flash?.row === r.key ? `${r.key}-${flash.at}` : r.key" :data-review-row="r.key" :class="{ 'qr-flash': flash?.row === r.key, 'qr-skip': kindOf(r) === 'skipped' }">
              <td v-if="selecting"><input type="checkbox" :checked="selected.has(r.key)" :aria-label="`Select #${r.n}`" @change="toggle(r)" /></td>
              <td class="strong">{{ r.n }}</td>
              <td class="qr-key-cell">
                <button class="linkish mono strong" type="button" @click="emit('edit', r.key)">{{ keyValue(r) || '—' }}</button>
                <div v-if="codes(r).length" class="qr-codes"><span v-for="x in codes(r)" :key="x.ref" class="chip tiny mono qr-code">{{ x.text }}</span></div>
              </td>
              <td class="qr-name"><span :class="{ muted: nameOf(r).auto }">{{ nameOf(r).name }}</span><span v-if="nameOf(r).auto" class="qr-auto">auto</span></td>
              <td>
                <select :value="r.type_id ?? ''" :aria-label="`Type of #${r.n}`" @change="inline(r, 'type', $event.target.value)">
                  <option v-if="!r.type_id" value="">Type needed</option>
                  <option v-for="t in types" :key="t.id" :value="t.id">{{ t.name }}</option>
                </select>
              </td>
              <td>
                <select :value="r.category_id ?? ''" :aria-label="`Category of #${r.n}`" :title="r.category_id ? categoryPath(r.category_id) : 'Type default'" @change="inline(r, 'category', $event.target.value)">
                  <option value="">Type default</option>
                  <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.label }}</option>
                </select>
              </td>
              <td>
                <select :value="r.status_id ?? ''" :aria-label="`Status of #${r.n}`" @change="inline(r, 'status', $event.target.value)">
                  <option value="">Default</option>
                  <option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option>
                </select>
              </td>
              <td v-if="o.location.mode !== 'none'"><button class="btn small qr-locbtn" type="button" :disabled="o.location.mode === 'fixed'" @click="openPicker('location', [r.key])"><span class="truncate">{{ locationName(r) }}</span></button></td>
              <td class="qr-state"><div class="qr-state-in">
                <span v-if="problems.get(r.key).skipped" class="chip tiny err">{{ problems.get(r.key).skipped }}</span>
                <span v-for="b in problems.get(r.key).blocking" :key="b" class="chip tiny err">{{ b }}</span>
                <span v-for="w in problems.get(r.key).warnings" :key="w" class="chip tiny warn">{{ w }}</span>
                <span v-if="!problems.get(r.key).skipped && !problems.get(r.key).blocking.length && !problems.get(r.key).warnings.length" class="chip tiny" :class="rowChip(r).cls" :title="rowChip(r).title"><Icon v-if="rowChip(r).icon" :name="rowChip(r).icon" size="sm" :class="{ spin: rowChip(r).spin }" />{{ rowChip(r).text }}</span>
                <span v-if="r.repeats > 1" class="chip tiny">×{{ r.repeats }}</span>
              </div></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!shown.length" class="muted small center">No devices here.</p>
    </div>

    <!-- phones: a card per device -->
    <div v-else class="qr-cards">
      <div
        v-for="r in shown"
        :key="flash?.row === r.key ? `${r.key}-${flash.at}` : r.key"
        class="qr-card"
        :class="{ 'qr-flash': flash?.row === r.key, 'qr-skip': kindOf(r) === 'skipped', sel: selected.has(r.key) }"
        :data-review-row="r.key"
        :data-n="r.n"
        role="button"
        tabindex="0"
        @click="onRowClick(r)"
        @keydown.enter="onRowClick(r)"
      >
        <div class="qr-l1">
          <input v-if="selecting" type="checkbox" :checked="selected.has(r.key)" :aria-label="`Select #${r.n}`" @click.stop @change="toggle(r)" />
          <span class="qr-n">#{{ r.n }}</span>
          <span class="mono strong truncate qr-key">{{ rowTitle(r) || '—' }}</span>
          <span v-if="r.repeats > 1" class="chip tiny">×{{ r.repeats }}</span>
          <span v-if="!problems.get(r.key).skipped" class="chip tiny" :class="rowChip(r).cls" :title="rowChip(r).title"><Icon v-if="rowChip(r).icon" :name="rowChip(r).icon" size="sm" :class="{ spin: rowChip(r).spin }" />{{ rowChip(r).text }}</span>
        </div>
        <div v-if="codes(r).length" class="qr-l2"><span v-for="x in codes(r)" :key="x.ref" class="chip tiny mono qr-code">{{ x.text }}</span></div>
        <div class="qr-l3" @click.stop>
          <button class="chip qr-chip" type="button" data-chip="type" @click="openPicker('type', [r.key])"><Icon name="shape" size="sm" /> {{ typeName(r) }}</button>
          <button class="chip qr-chip" type="button" data-chip="category" @click="openPicker('category', [r.key])"><Icon name="folder" size="sm" /> {{ categoryName(r) }}</button>
          <button class="chip qr-chip" type="button" data-chip="status" @click="openPicker('status', [r.key])"><Icon name="flag" size="sm" /> {{ statusName(r) }}</button>
          <button v-if="o.location.mode !== 'none'" class="chip qr-chip" type="button" data-chip="location" :disabled="o.location.mode === 'fixed'" @click="openPicker('location', [r.key])"><Icon name="map-marker" size="sm" /> {{ locationName(r) }}</button>
        </div>
        <div v-if="nameOf(r).name" class="qr-l4 small"><span class="muted">Name:</span> <span :class="{ muted: nameOf(r).auto }">{{ nameOf(r).name }}</span><span v-if="nameOf(r).auto" class="qr-auto">auto</span></div>
        <div v-if="problems.get(r.key).skipped || problems.get(r.key).blocking.length || problems.get(r.key).warnings.length" class="qr-l5">
          <span v-if="problems.get(r.key).skipped" class="chip tiny err">{{ problems.get(r.key).skipped }}</span>
          <span v-for="b in problems.get(r.key).blocking" :key="b" class="chip tiny err">{{ b }}</span>
          <span v-for="w in problems.get(r.key).warnings" :key="w" class="chip tiny warn">{{ w }}</span>
        </div>
      </div>
      <p v-if="!shown.length" class="muted small center">No devices here.</p>
    </div>

    <div v-lift-toasts class="selbar qr-bar">
      <button class="btn" type="button" data-testid="quick-back" @click="emit('back')"><Icon name="chevron-left" size="sm" /> Back to scanning</button>
      <span class="spacer"></span>
      <button class="btn primary qr-confirm" :class="{ blocked: stats.blocked }" type="button" :aria-disabled="!!stats.blocked || !stats.create" :disabled="!stats.create && !stats.blocked" data-testid="quick-confirm" @click="onConfirm">{{ confirmText }}</button>
    </div>

    <QuickPicker v-if="picker" :kind="picker.kind" :model-value="picker.value" :wf="wf" :type-id="picker.typeId" @pick="onPick" @close="picker = null" />
    <PopSheet v-if="setField" title="Set field" :width="440" testid="quick-set-field" @close="setField = null">
      <div class="field">
        <label>Field</label>
        <FieldPicker v-model="setField.path" use="write" :type-id="fieldTypeId" />
      </div>
      <div class="field mb0">
        <label for="qr-field-value">Value</label>
        <input id="qr-field-value" v-model="setField.value" autocomplete="off" />
        <span class="help">For the {{ selKeys.length }} selected {{ selKeys.length === 1 ? 'device' : 'devices' }}; empty clears it.</span>
      </div>
      <template #foot>
        <span class="spacer"></span>
        <button class="btn" type="button" @click="setField = null">Cancel</button>
        <button class="btn primary" type="button" :disabled="!setField.path" data-testid="quick-set-field-apply" @click="applyField">Set</button>
      </template>
    </PopSheet>
  </div>
</template>

<style scoped>
.qreview { display: flex; flex-direction: column; gap: 0.75rem; min-width: 0; }
.qr-head { display: flex; flex-direction: column; gap: 0.2rem; }
.qr-tools { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; }
.qr-pills { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.qr-pill { border: 1px solid var(--border-strong); cursor: pointer; font: inherit; font-size: 0.85rem; font-weight: 600; min-height: 36px; padding: 0.25rem 0.75rem; }
.qr-pill.on { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
.qr-check { display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; }
.qr-selbar { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; padding: 0.5rem 0.6rem; border-radius: var(--radius); background: var(--accent-soft); }
.qr-cards { display: flex; flex-direction: column; gap: 0.5rem; }
.qr-card {
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev); padding: 0.55rem 0.7rem; display: flex; flex-direction: column; gap: 0.35rem;
  cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 120px; min-width: 0;
}
.qr-card.sel { border-color: var(--accent); background: var(--accent-soft); }
.qr-skip { opacity: 0.72; }
.qr-flash { animation: qr-flash 1s ease-out; }
@keyframes qr-flash { 0%, 40% { box-shadow: 0 0 0 3px var(--success); } 100% { box-shadow: 0 0 0 0 transparent; } }
.qr-l1 { display: flex; align-items: center; gap: 0.45rem; min-width: 0; }
.qr-n { font-weight: 800; color: var(--text-muted); }
.qr-key { flex: 1; min-width: 0; }
.qr-l2, .qr-l3, .qr-l5 { display: flex; flex-wrap: wrap; gap: 0.3rem; min-width: 0; }
.qr-chip { border: 1px solid var(--border-strong); cursor: pointer; font: inherit; font-size: 0.82rem; font-weight: 600; min-height: 36px; padding: 0.2rem 0.65rem; color: var(--text); max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.qr-chip .icon { color: var(--text-muted); }
.qr-chip:disabled { cursor: default; opacity: 0.75; }
.qr-code { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.qr-l4 { overflow-wrap: anywhere; }
.qr-auto { margin-left: 0.35rem; font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
.qr-table th, .qr-table td { padding: 0.4rem 0.4rem; vertical-align: middle; }
.qr-table th { white-space: nowrap; }
.qr-table select { width: 100%; min-width: 6rem; max-width: 9rem; min-height: 34px; padding: 0.2rem 0.3rem; }
.qr-key-cell { min-width: 7rem; max-width: 12rem; overflow-wrap: anywhere; }
.qr-codes { display: flex; flex-wrap: wrap; gap: 0.2rem; margin-top: 0.2rem; }
.qr-state { min-width: 6.5rem; max-width: 10rem; }
.qr-state-in { display: flex; flex-wrap: wrap; gap: 0.25rem; }
.qr-state .chip { white-space: normal; }
.qr-name { min-width: 7rem; max-width: 12rem; overflow-wrap: break-word; }
.qr-auto { white-space: nowrap; }
.qr-locbtn { width: 100%; max-width: 9rem; justify-content: flex-start; }
/* phones: both buttons in one row (their text wraps inside them); the bar in the page's own colors (the inverted .selbar
   turns light gray in dark mode), its main button in the accent color - amber while devices need fixing (the page
   background on amber reads well in both themes: light on dark amber, dark on light amber) */
.qr-bar { flex-wrap: nowrap; background: var(--bg-elev); color: var(--text); border: 1px solid var(--border-strong); }
.qr-bar .btn { white-space: normal; line-height: 1.15; min-height: 44px; text-align: center; color: var(--text); border-color: var(--border-strong); background: var(--bg-elev); }
.qr-bar .btn:not(.primary):hover:not(:disabled) { background: var(--bg-hover); }
.qr-bar .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.qr-bar .btn.primary:not(.blocked):hover:not(:disabled) { background: var(--accent-strong); }
.qr-bar .btn.primary.blocked { background: var(--warning); border-color: var(--warning); color: var(--bg); }
.linkish { border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; padding: 0; text-align: left; }
@media (min-width: 960px) {
  .qr-bar { position: static; background: transparent; color: inherit; box-shadow: none; padding: 0; border: 0; }
}
</style>
