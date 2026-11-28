<script setup>
import { ref } from 'vue'
import FieldDefsEditor from '@/components/FieldDefsEditor.vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { del, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toastError } from '@/lib/ui'

const edit = ref(null)
const errors = ref({})

function open(t) {
  errors.value = {}
  edit.value = t ? JSON.parse(JSON.stringify(t)) : { name: '', icon: 'map-marker', color: '', fields: [], label_template_id: null, code_prefix: 'L-', code_mode: 'random', code_length: 6, can_hold_items: true, sort_order: store.locationTypes.length }
}
async function save() {
  try {
    const { id, ...body } = edit.value
    if (id) await put(`/api/location-types/${id}`, body)
    else await post('/api/location-types', body)
    edit.value = null
    await loadBootstrap()
  } catch (e) {
    errors.value = e.fieldErrors || {}
    toastError(e)
  }
}
async function remove(t) {
  if (!(await confirmDialog(`Delete location type ${t.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/location-types/${t.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb"><p class="small muted grow mb0">Kinds of places: site, room, rack, shelf, box… Any location can be inside any other.</p><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Type</button></div>
    <div class="card flush">
      <div v-for="t in store.locationTypes" :key="t.id" class="list-item">
        <TypeIcon :location-type-id="t.id" />
        <span class="grow"><span class="title">{{ t.name }}</span><span class="sub">codes {{ t.code_prefix }}… · {{ t.fields.length }} fields</span></span>
        <button class="btn ghost icon-only small" type="button" @click="open(t)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(t)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>
    <Modal v-if="edit" wide :title="edit.id ? `Location type: ${edit.name}` : 'New location type'" @close="edit = null">
      <div class="form-grid three">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" :color="edit.color" /></div>
        <div class="field"><label>Colour</label><input v-model="edit.color" type="color" class="color-input" /></div>
        <div class="field"><label>Code prefix</label><input v-model="edit.code_prefix" class="mono" /></div>
        <div class="field"><label>Numbering</label><select v-model="edit.code_mode"><option value="random">Random</option><option value="sequential">Sequential</option></select></div>
        <div class="field"><label>Length</label><input v-model.number="edit.code_length" type="number" min="3" max="16" /></div>
        <div class="field"><label>Label template</label>
          <select v-model="edit.label_template_id"><option :value="null">Default location template</option><option v-for="t in store.templates.filter((x) => x.target === 'location' || x.target === 'any')" :key="t.id" :value="t.id">{{ t.name }}</option></select>
        </div>
      </div>
      <h3>Fields</h3>
      <FieldDefsEditor v-model="edit.fields" :errors="errors" />
      <template #footer><button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button></template>
    </Modal>
  </div>
</template>
