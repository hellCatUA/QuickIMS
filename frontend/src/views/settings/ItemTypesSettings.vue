<script setup>
import { computed, ref } from 'vue'
import FieldDefsEditor from '@/components/FieldDefsEditor.vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import ScanField from '@/components/ScanField.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { del, post, put } from '@/lib/api'
import { categoryPath, loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const edit = ref(null)
const errors = ref({})
const newCode = ref('')
const showArchived = ref(false)
const list = computed(() => store.itemTypes.filter((t) => showArchived.value || !t.is_archived))

function open(t) {
  errors.value = {}
  edit.value = t
    ? JSON.parse(JSON.stringify(t))
    : { name: '', description: '', icon: '', color: '', category_id: null, tracking: 'unit', unit: 'pcs', fields: [], default_status_id: null,
        label_template_id: null, code_prefix: '', code_mode: 'random', code_length: 7, name_template: '', min_quantity: null, sort_order: 0, is_archived: false, identifiers: [] }
}
async function save() {
  try {
    const { id, identifiers, ...body } = edit.value
    const saved = id ? await put(`/api/item-types/${id}`, body) : await post('/api/item-types', body)
    edit.value = { ...edit.value, id: saved.id, identifiers: saved.identifiers }
    await loadBootstrap()
    toast('Saved', 'ok')
  } catch (e) {
    errors.value = e.fieldErrors || {}
    toastError(e)
  }
}
async function addCode() {
  if (!edit.value.id) return toast('Save the type first', 'warn')
  try {
    const saved = await post(`/api/item-types/${edit.value.id}/identifiers`, { kind: 'gtin', value: newCode.value })
    edit.value.identifiers = saved.identifiers
    newCode.value = ''
  } catch (e) {
    toastError(e)
  }
}
async function removeCode(i) {
  try {
    await del(`/api/identifiers/${i.id}`)
    edit.value.identifiers = edit.value.identifiers.filter((x) => x.id !== i.id)
  } catch (e) {
    toastError(e)
  }
}
async function remove(t) {
  if (!(await confirmDialog(`Delete type ${t.name}?`, 'Only possible when no items use it - archive it otherwise.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/item-types/${t.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
const example = computed(() => {
  const e = edit.value
  if (!e) return ''
  return e.code_mode === 'sequential' ? `${e.code_prefix}${'1'.padStart(e.code_length, '0')}` : `${e.code_prefix}${'7K3M9QXAB4HJ'.slice(0, e.code_length)}`
})
</script>

<template>
  <div>
    <div class="row mb">
      <p class="small muted grow mb0">An item type is a template: its fields, how codes look, which label prints, and whether it is counted per unit or by quantity.</p>
      <label class="check small"><input v-model="showArchived" type="checkbox" /> archived</label>
      <button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Type</button>
    </div>
    <div class="card flush">
      <div v-for="t in list" :key="t.id" class="list-item">
        <TypeIcon :type-id="t.id" />
        <span class="grow"><span class="title">{{ t.name }}<span v-if="t.is_archived" class="chip tiny">archived</span></span>
          <span class="sub">{{ t.tracking === 'bulk' ? `by quantity (${t.unit})` : 'per unit' }} · {{ t.fields.length }} fields · codes {{ t.code_prefix || '' }}… · {{ categoryPath(t.category_id) || 'no category' }}</span></span>
        <button class="btn ghost icon-only small" type="button" @click="open(t)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(t)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>

    <Modal v-if="edit" wide :title="edit.id ? `Item type: ${edit.name}` : 'New item type'" @close="edit = null">
      <div class="form-grid three">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" :color="edit.color" /></div>
        <div class="field"><label>Colour</label><input v-model="edit.color" type="color" class="color-input" /></div>
        <div class="field"><label>Category</label>
          <select v-model="edit.category_id"><option :value="null">—</option><option v-for="c in store.categories" :key="c.id" :value="c.id">{{ categoryPath(c.id) }}</option></select>
        </div>
        <div class="field"><label>Counted</label>
          <select v-model="edit.tracking"><option value="unit">Per unit (serial numbers)</option><option value="bulk">By quantity (consumables)</option></select>
        </div>
        <div v-if="edit.tracking === 'bulk'" class="field"><label>Unit</label><input v-model="edit.unit" placeholder="pcs, m, kg" /></div>
        <div v-if="edit.tracking === 'bulk'" class="field"><label>Low stock below</label><input v-model.number="edit.min_quantity" type="number" min="0" step="any" /></div>
        <div class="field"><label>Default status</label>
          <select v-model="edit.default_status_id"><option :value="null">Global default</option><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <div class="field"><label>Label template</label>
          <select v-model="edit.label_template_id"><option :value="null">Default item template</option><option v-for="t in store.templates.filter((x) => x.target === 'item' || x.target === 'any')" :key="t.id" :value="t.id">{{ t.name }}</option></select>
        </div>
      </div>
      <div class="field"><label>Description</label><input v-model="edit.description" /></div>
      <fieldset>
        <legend>QuickIMS codes</legend>
        <div class="form-grid three">
          <div class="field"><label>Prefix</label><input v-model="edit.code_prefix" class="mono" placeholder="e.g. AP-" /></div>
          <div class="field"><label>Numbering</label><select v-model="edit.code_mode"><option value="random">Random (A-Z, 0-9)</option><option value="sequential">Sequential numbers</option></select></div>
          <div class="field"><label>Length</label><input v-model.number="edit.code_length" type="number" min="3" max="16" /></div>
        </div>
        <p class="small muted mb0">Example: <span class="code-tag">{{ example }}</span></p>
      </fieldset>
      <div class="field"><label>Automatic name</label><input v-model="edit.name_template" class="mono" placeholder="{{f.manufacturer}} {{f.model}}" /><span class="help">Used when an item is saved without a name. <code v-pre>{{f.key}}</code> = field, <code v-pre>{{ident.serial}}</code> = code.</span></div>
      <h3>Fields</h3>
      <FieldDefsEditor v-model="edit.fields" :errors="errors" />
      <h3 class="mt">Product barcodes (EAN / UPC)</h3>
      <p class="small muted">Scanning one of these codes (e.g. on the box) selects this type while receiving.</p>
      <div class="row wrap mb"><span v-for="i in edit.identifiers || []" :key="i.id" class="chip">{{ i.value }} <a href="#" @click.prevent="removeCode(i)">×</a></span></div>
      <div class="input-group"><ScanField v-model="newCode" code-mode placeholder="Scan or type the product barcode" @scan="addCode" @enter="addCode" /><button class="btn" type="button" @click="addCode">Add</button></div>
      <label class="check mt"><input v-model="edit.is_archived" type="checkbox" /> Archived (cannot be used for new items)</label>
      <template #footer>
        <button class="btn" type="button" @click="edit = null">Close</button>
        <button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button>
      </template>
    </Modal>
  </div>
</template>
