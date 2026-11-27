<script setup>
import { computed, ref } from 'vue'
import FieldDefsEditor from '@/components/FieldDefsEditor.vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import { del, post, put } from '@/lib/api'
import { categoryPath, loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toastError } from '@/lib/ui'

const edit = ref(null)
const errors = ref({})
const sorted = computed(() => [...store.categories].sort((a, b) => categoryPath(a.id).localeCompare(categoryPath(b.id))))
const depth = (c) => categoryPath(c.id).split(' / ').length - 1

function open(c, parentId = null) {
  errors.value = {}
  edit.value = c ? JSON.parse(JSON.stringify(c)) : { name: '', parent_id: parentId, description: '', color: '', icon: '', fields: [], sort_order: 0 }
}
async function save() {
  try {
    const { id, ...body } = edit.value
    if (id) await put(`/api/categories/${id}`, body)
    else await post('/api/categories', body)
    edit.value = null
    await loadBootstrap()
  } catch (e) {
    errors.value = e.fieldErrors || {}
    toastError(e)
  }
}
async function remove(c) {
  if (!(await confirmDialog(`Delete category ${c.name}?`, 'Sub-categories move up one level.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/categories/${c.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb"><p class="small muted grow mb0">Categories and sub-categories group items. Fields defined on a category are inherited by every item in it and in its sub-categories.</p><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Category</button></div>
    <div class="card flush">
      <div v-for="c in sorted" :key="c.id" class="list-item">
        <span :style="{ paddingLeft: depth(c) * 1.2 + 'rem' }" class="grow">
          <span class="title"><Icon :name="c.icon || 'shape'" size="sm" /> {{ c.name }}</span>
          <span class="sub">{{ c.fields.length }} fields</span>
        </span>
        <button class="btn ghost small" type="button" @click="open(null, c.id)"><Icon name="plus" size="sm" /> Sub</button>
        <button class="btn ghost icon-only small" type="button" @click="open(c)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(c)"><Icon name="delete" size="sm" /></button>
      </div>
      <div v-if="!sorted.length" class="empty small">No categories.</div>
    </div>
    <Modal v-if="edit" wide :title="edit.id ? 'Edit category' : 'New category'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Parent</label>
          <select v-model="edit.parent_id"><option :value="null">— top level —</option><option v-for="c in sorted.filter((x) => x.id !== edit.id)" :key="c.id" :value="c.id">{{ categoryPath(c.id) }}</option></select>
        </div>
        <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" /></div>
        <div class="field"><label>Description</label><input v-model="edit.description" /></div>
      </div>
      <h3>Fields for items in this category</h3>
      <FieldDefsEditor v-model="edit.fields" :errors="errors" />
      <template #footer><button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button></template>
    </Modal>
  </div>
</template>
