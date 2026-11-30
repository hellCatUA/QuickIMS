<script setup>
// Edit custom field definitions (used by item types, categories and location types).
// allowUnique (item types and categories): code and text fields with "Find by scanning" get the checkbox "Unique": its
// values identify one item, so Receive treats a second item with the same value as a duplicate (design F3a; stored as
// unique: true, only while it applies).
import Icon from './Icon.vue'

const fields = defineModel({ type: Array, default: () => [] })
defineProps({
  errors: { type: Object, default: () => ({}) },
  allowUnique: { type: Boolean, default: false },
})

const TYPES = [
  ['text', 'Text'], ['textarea', 'Long text'], ['code', 'Code / serial (scannable)'], ['number', 'Number'],
  ['integer', 'Whole number'], ['date', 'Date'], ['boolean', 'Yes / no'], ['select', 'Choice'],
  ['multiselect', 'Multiple choice'], ['url', 'Link'], ['email', 'E-mail'],
]

// "Unique" only means something for a scannable value that finds the item
const canBeUnique = (f) => (f.type === 'code' || f.type === 'text') && !!f.lookup
const slug = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)

function update(i, patch) {
  const next = fields.value.map((f) => ({ ...f }))
  const f = { ...next[i], ...patch }
  if ('label' in patch && (!next[i].key || next[i]._autoKey)) {
    f.key = slug(patch.label) || ''
    if (f.key && !/^[a-z]/.test(f.key)) f.key = 'f_' + f.key
    f._autoKey = true
  }
  if ('key' in patch) f._autoKey = false
  if ('type' in patch && patch.type === 'code' && f.lookup === undefined) f.lookup = true
  if (!canBeUnique(f)) delete f.unique // no hidden flag on a field that cannot use it
  next[i] = f
  fields.value = next
}
function add() {
  fields.value = [...fields.value, { key: '', label: '', type: 'text', required: false, lookup: false, list: false, options: [], unit: '', help: '', _autoKey: true }]
}
function remove(i) {
  fields.value = fields.value.filter((_, j) => j !== i)
}
function move(i, d) {
  const next = [...fields.value]
  const j = i + d
  if (j < 0 || j >= next.length) return
  ;[next[i], next[j]] = [next[j], next[i]]
  fields.value = next
}
</script>

<template>
  <div>
    <div v-for="(f, i) in fields" :key="i" class="card" style="padding: 0.75rem">
      <div class="form-grid three">
        <div class="field">
          <label>Label</label>
          <input :value="f.label" placeholder="e.g. Serial number" @input="update(i, { label: $event.target.value })" />
        </div>
        <div class="field">
          <label>Key</label>
          <input :value="f.key" class="mono" placeholder="serial" @input="update(i, { key: $event.target.value })" />
          <span class="help">Used in labels as <code v-pre>{{f.</code><code>{{ f.key || 'key' }}</code><code v-pre>}}</code></span>
        </div>
        <div class="field">
          <label>Type</label>
          <select :value="f.type" @change="update(i, { type: $event.target.value })">
            <option v-for="[v, l] in TYPES" :key="v" :value="v">{{ l }}</option>
          </select>
        </div>
      </div>
      <div v-if="f.type === 'select' || f.type === 'multiselect'" class="field">
        <label>Options (comma separated)</label>
        <input :value="(f.options || []).join(', ')" @change="update(i, { options: $event.target.value.split(',').map((s) => s.trim()).filter(Boolean) })" />
      </div>
      <div class="form-grid two">
        <div class="field"><label>Help text</label><input :value="f.help" @input="update(i, { help: $event.target.value })" /></div>
        <div class="field"><label>Unit</label><input :value="f.unit" placeholder="e.g. W, m, kg" @input="update(i, { unit: $event.target.value })" /></div>
      </div>
      <div class="row wrap">
        <label class="check"><input type="checkbox" :checked="f.required" @change="update(i, { required: $event.target.checked })" /> Required</label>
        <label class="check" title="Scanning this value finds the item"><input type="checkbox" :checked="f.lookup" @change="update(i, { lookup: $event.target.checked })" /> Find by scanning</label>
        <label class="check"><input type="checkbox" :checked="f.list" @change="update(i, { list: $event.target.checked })" /> Show in lists</label>
        <label v-if="allowUnique && canBeUnique(f)" class="check fd-unique" data-testid="field-unique">
          <input type="checkbox" :checked="!!f.unique" @change="update(i, { unique: $event.target.checked || undefined })" /> Unique – warn when another item has the same value
        </label>
        <span class="spacer"></span>
        <button class="btn ghost icon-only small" type="button" title="Move up" @click="move(i, -1)"><Icon name="arrow-up" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" title="Move down" @click="move(i, 1)"><Icon name="arrow-down" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" title="Remove field" @click="remove(i)"><Icon name="delete" size="sm" /></button>
      </div>
      <div v-if="errors[f.label] || errors[f.key]" class="error small">{{ errors[f.label] || errors[f.key] }}</div>
    </div>
    <button class="btn" type="button" @click="add"><Icon name="plus" size="sm" /> Add field</button>
  </div>
</template>

<style scoped>
/* a label that wraps on a phone keeps its checkbox full size, next to the first line */
.fd-unique { align-items: flex-start; }
.fd-unique input { flex-shrink: 0; margin-top: 2px; }
</style>
