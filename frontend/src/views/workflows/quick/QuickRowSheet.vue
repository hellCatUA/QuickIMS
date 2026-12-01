<script setup>
// Quick scan's row editor (design F2 Q3, the sheet "Device #12"): the key field (e.g. Serial number), the other codes,
// the name (linked to the automatic name until someone types one), the asked values, type, category, status, location,
// the fields of the type and category (the workflow's "Type fields in the form" respected: required ones always, the
// others under More fields), the item questions, Remove from batch, and for an administrator on a device that is in
// QuickIMS already "Receive anyway". It edits the row in place (QuickReceive keeps one undo step for it).
// While it is open a scan goes into its focused field, else into the first empty field the scan rules (or the key field)
// say - handleScan(), called by QuickReceive.
import { computed, ref } from 'vue'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import ScanField from '@/components/ScanField.vue'
import NameField from '@/components/fields/NameField.vue'
import NameInputs from '@/components/fields/NameInputs.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { askedInputs, formIdentifiers } from '@/lib/fields/naming'
import { extraKinds, identityValues, keyValue, ownerIndex, refKind, refLabel, refShort, rowFields, unitTypes } from '@/lib/receive/batch'
import { materialize } from '@/lib/scan/materialize'
import { applyRules, prepareScan } from '@/lib/scan/rules'
import { doubleScan } from '@/lib/scanner/session'
import { categoryPath, find, store } from '@/lib/store'
import { feedback, toast } from '@/lib/ui'
import PromptFields from '../PromptFields.vue'
import QuickPicker from './QuickPicker.vue'

const props = defineProps({
  row: { type: Object, required: true },
  batch: { type: Object, required: true },
  wf: { type: Object, required: true },
  admin: { type: Boolean, default: false },
  fix: { type: Boolean, default: false }, // a failed row: "Save and send"
})
const emit = defineEmits(['close', 'remove', 'send'])

const o = computed(() => props.wf.options)
const r = computed(() => props.row)
const picker = ref('')
const more = ref(false)
const isEmpty = (v) => v === null || v === undefined || String(v).trim() === ''

const types = computed(() => unitTypes(props.wf))
const fields = computed(() => rowFields(r.value))
const keyKind = computed(() => refKind(r.value.key_ref))
// the key field is shown once, at the top; the fields below are the others
const shown = computed(() => fields.value.filter((f) => !(f.key === keyKind.value)))
const listed = computed(() => {
  const all = o.value.type_fields === 'none' ? shown.value.filter((f) => f.required) : shown.value
  return { main: all.filter((f) => f.required || o.value.type_fields === 'all'), more: o.value.type_fields === 'required' ? all.filter((f) => !f.required) : [] }
})
const itemPrompts = computed(() => (o.value.prompts || []).filter((p) => p.scope === 'item'))
const asked = computed(() => askedInputs(r.value.type_id))

const refOfField = (key) => (Object.prototype.hasOwnProperty.call(r.value.values, `ident.${key}`) ? `ident.${key}` : `f.${key}`)
function valueOfField(key) {
  const v = r.value.values[`f.${key}`] ?? r.value.values[`ident.${key}`]
  return v ?? r.value.fields?.[key] ?? ''
}
function setValue(ref, v) {
  const values = { ...r.value.values }
  if (isEmpty(v)) delete values[ref]
  else values[ref] = typeof v === 'string' ? v : v
  r.value.values = values
}
// FieldInputs edits a {key: value} object: written back as field references
const fieldModel = computed({
  get: () => Object.fromEntries(fields.value.map((f) => [f.key, valueOfField(f.key)])),
  set: (next) => {
    for (const f of fields.value) {
      const before = valueOfField(f.key)
      if (next[f.key] !== before) setValue(refOfField(f.key), next[f.key])
    }
  },
})
const keyModel = computed({
  get: () => keyValue(r.value),
  set: (v) => setValue(r.value.key_ref, v),
})
const otherCodes = computed(() => {
  const fieldKeys = new Set(fields.value.map((f) => f.key))
  return Object.entries(r.value.values)
    .filter(([ref, v]) => ref !== r.value.key_ref && !isEmpty(v) && !(fieldKeys.has(refKind(ref)) && (ref.startsWith('f.') || ref.startsWith('ident.'))))
    .map(([ref, v]) => ({ ref, text: `${refShort(ref, r.value.type_id)} ${v}` }))
})
// same-for-all values the row's type does not use (they are not saved)
const notUsed = computed(() => {
  const keys = new Set(fields.value.map((f) => f.key))
  const labelOf = (k) => [...store.itemTypes, ...store.categories].flatMap((x) => x.fields || []).find((f) => f.key === k)?.label || k
  return Object.keys(r.value.fields || {}).filter((k) => !keys.has(k) && !isEmpty(r.value.fields[k])).map(labelOf)
})
const nameValues = computed(() => {
  const { attributes, identifiers } = materialize(r.value.values, fields.value)
  const same = Object.fromEntries(Object.entries(r.value.fields || {}).filter(([k]) => fields.value.some((f) => f.key === k)))
  const attrs = { ...same, ...attributes }
  return {
    statusId: r.value.status_id ?? o.value.status_id ?? null,
    location: r.value.location ? { name: r.value.location.name || '', path: r.value.location.path || '', code: r.value.location.code || '' } : null,
    attributes: attrs,
    identifiers: formIdentifiers(identifiers, attrs, fields.value),
  }
})
const typeName = computed(() => find.type(r.value.type_id)?.name || 'Set later')
const categoryText = computed(() => {
  const t = find.type(r.value.type_id)
  if (r.value.category_id) return categoryPath(r.value.category_id)
  return t?.category_id ? `Type default (${categoryPath(t.category_id)})` : 'Type default'
})
const statusText = computed(() => find.status(r.value.status_id)?.name || (find.status(o.value.status_id) ? `Workflow default (${find.status(o.value.status_id).name})` : 'Type default'))

function setType(v) {
  r.value.type_id = v === '' || v === null ? null : Number(v)
}
function setStatus(v) {
  r.value.status_id = v === '' || v === null ? null : Number(v)
}
function onPick(kind, v) {
  picker.value = ''
  if (kind === 'category') r.value.category_id = v
  else if (kind === 'location') r.value.location = v
}

/** Another row of the batch that has this identity value already, or null. */
function otherRow(ref, value) {
  const kinds = extraKinds(props.batch, props.wf)
  const owners = ownerIndex(props.batch, kinds)
  for (const i of identityValues({ [ref]: value }, kinds)) {
    const key = owners.get(i.key)
    if (key && key !== r.value.key) return props.batch.rows.find((x) => x.key === key)
  }
  return null
}
function put(ref, value, source) {
  const other = otherRow(ref, value)
  if (other) {
    doubleScan('receive', source, 'warn')
    toast(`Already in this batch: #${other.n}`, 'warn')
    return false
  }
  setValue(ref, value)
  return true
}
/** A scan while the editor is open: its focused field, else the scan rules, else the key field or the first empty code field. */
function handleScan(value, source = 'manual') {
  const p = prepareScan(value)
  const text = p.text
  if (!text) return
  const focused = document.activeElement?.closest?.('[data-scan-key]')?.dataset?.scanKey || ''
  if (focused === 'key') return put(r.value.key_ref, text, source) && feedback.ok()
  if (focused.startsWith('f:')) return put(refOfField(focused.slice(2)), text, source) && feedback.ok()
  if (focused.startsWith('p:')) {
    r.value.prompts = { ...r.value.prompts, [focused.slice(2)]: text }
    return feedback.ok()
  }
  if (focused.startsWith('input.')) {
    r.value.input = { ...r.value.input, [focused.slice(6)]: text }
    return feedback.ok()
  }
  const hit = applyRules(p, store.scanRules, { typeId: r.value.type_id ?? null, fields: r.value.type_id ? fields.value : null })
  if (hit) {
    let filled = 0
    for (const [ref, v] of Object.entries(hit.values)) {
      if (ref === 'ignore' || !isEmpty(r.value.values[ref])) continue
      if (put(ref, v, source)) filled++
    }
    if (filled) return feedback.ok()
    feedback.warn()
    return toast('Nothing to fill in: those fields are filled already', 'warn')
  }
  if (isEmpty(keyValue(r.value))) return put(r.value.key_ref, text, source) && feedback.ok()
  const code = fields.value.find((f) => f.type === 'code' && isEmpty(valueOfField(f.key)))
  if (code) return put(refOfField(code.key), text, source) && feedback.ok()
  feedback.warn()
  toast('No empty code field on this device', 'warn')
}
defineExpose({ handleScan })
</script>

<template>
  <PopSheet :title="`Device #${row.n}`" :width="560" mode="auto" testid="quick-row-sheet" @close="emit('close')">
    <div v-if="row.check === 'exists'" class="notice error small">
      <Icon name="alert-outline" size="sm" />
      <div class="grow">
        In QuickIMS already: {{ row.exists?.name }} ({{ row.exists?.code }}).
        <label v-if="admin" class="check qrs-anyway"><input v-model="row.allow_duplicate" type="checkbox" data-testid="quick-receive-anyway" /> Receive anyway (creates a second item with this serial number)</label>
      </div>
    </div>
    <div v-else-if="row.check === 'queued'" class="notice error small"><Icon name="alert-outline" size="sm" /> Already received on this device – waiting to be sent.</div>

    <div class="field" data-scan-key="key">
      <label for="qrs-key">{{ refLabel(row.key_ref, row.type_id) }}</label>
      <ScanField id="qrs-key" v-model="keyModel" code-mode />
    </div>
    <div v-if="otherCodes.length" class="field">
      <label>Other codes</label>
      <div class="row wrap">
        <span v-for="c in otherCodes" :key="c.ref" class="chip qrs-code">{{ c.text }} <button class="qrs-x" type="button" :title="`Remove ${c.text}`" @click="setValue(c.ref, '')">×</button></span>
      </div>
    </div>
    <NameField v-model="row.name" v-model:inputs="row.input" :type-id="row.type_id" :category-id="row.category_id" :values="nameValues" :show-inputs="false" id="qrs-name" />
    <NameInputs v-if="asked.length" v-model="row.input" :type-id="row.type_id" />

    <div class="form-grid two">
      <div class="field">
        <label for="qrs-type">Type</label>
        <select id="qrs-type" :value="row.type_id ?? ''" data-testid="quick-row-type" @change="setType($event.target.value)">
          <option v-if="!row.type_id" value="">Choose a type</option>
          <option v-for="t in types" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </div>
      <div class="field">
        <label>Category</label>
        <button class="btn qrs-pick" type="button" data-testid="quick-row-category" @click="picker = 'category'"><Icon name="folder" size="sm" /> <span class="truncate">{{ categoryText }}</span></button>
      </div>
      <div class="field">
        <label for="qrs-status">Status</label>
        <select id="qrs-status" :value="row.status_id ?? ''" @change="setStatus($event.target.value)">
          <option value="">{{ find.status(o.status_id) ? `Workflow default (${find.status(o.status_id).name})` : 'Type default' }}</option>
          <option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </div>
      <div v-if="o.location.mode !== 'none'" class="field">
        <label>Location</label>
        <button class="btn qrs-pick" type="button" :disabled="o.location.mode === 'fixed'" data-testid="quick-row-location" @click="picker = 'location'"><Icon name="map-marker" size="sm" /> <span class="truncate">{{ row.location?.path || row.location?.name || 'Choose a location' }}</span></button>
      </div>
    </div>
    <FieldInputs v-if="listed.main.length" v-model="fieldModel" :fields="listed.main" />
    <template v-if="listed.more.length">
      <button class="btn ghost small" type="button" @click="more = !more"><Icon :name="more ? 'chevron-down' : 'chevron-right'" size="sm" /> More fields</button>
      <FieldInputs v-if="more" v-model="fieldModel" :fields="listed.more" />
    </template>
    <p v-if="notUsed.length" class="small muted">Not used by {{ typeName }}: {{ notUsed.join(', ') }}</p>
    <PromptFields v-if="itemPrompts.length" v-model="row.prompts" :prompts="itemPrompts" />

    <template #foot>
      <button v-if="!fix" class="btn danger" type="button" data-testid="quick-row-remove" @click="emit('remove')"><Icon name="delete" size="sm" /> Remove from batch</button>
      <span class="spacer"></span>
      <button v-if="fix" class="btn primary" type="button" data-testid="quick-row-send" @click="emit('send')">Save and send</button>
      <button v-else class="btn primary" type="button" data-testid="quick-row-done" @click="emit('close')">Done</button>
    </template>
    <QuickPicker v-if="picker" :kind="picker" :model-value="picker === 'category' ? row.category_id : row.location" :wf="wf" :type-id="row.type_id" @pick="onPick(picker, $event)" @close="picker = ''" />
  </PopSheet>
</template>

<style scoped>
.qrs-anyway { margin-top: 0.4rem; align-items: flex-start; }
.qrs-pick { width: 100%; justify-content: flex-start; min-height: 40px; }
.qrs-code { font-family: var(--mono); max-width: 100%; }
.qrs-x { border: 0; background: none; color: inherit; font: inherit; font-weight: 800; cursor: pointer; padding: 0 0.2rem; min-width: 24px; min-height: 24px; }
</style>
