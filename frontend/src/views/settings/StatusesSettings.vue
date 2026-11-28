<script setup>
import { ref } from 'vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import StatusChip from '@/components/StatusChip.vue'
import { del, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const edit = ref(null)
const replaceFor = ref(null)
const replaceWith = ref(null)

function open(s) {
  edit.value = s ? { ...s } : { name: '', color: '#2563eb', icon: '', description: '', sort_order: store.statuses.length, is_default: false, is_closed: false }
}
async function save() {
  try {
    const { id, ...body } = edit.value
    if (id) await put(`/api/statuses/${id}`, body)
    else await post('/api/statuses', body)
    edit.value = null
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
async function remove(s, replacement = null) {
  try {
    await del(`/api/statuses/${s.id}${replacement ? `?replace_with=${replacement}` : ''}`)
    replaceFor.value = null
    await loadBootstrap()
    toast('Status deleted', 'ok')
  } catch (e) {
    if (e.status === 409) {
      replaceFor.value = s
      replaceWith.value = store.statuses.find((x) => x.id !== s.id)?.id
    } else toastError(e)
  }
}
async function move(s, d) {
  const list = [...store.statuses]
  const i = list.indexOf(s)
  const j = i + d
  if (j < 0 || j >= list.length) return
  ;[list[i], list[j]] = [list[j], list[i]]
  try {
    for (const [n, x] of list.entries()) if (x.sort_order !== n) await put(`/api/statuses/${x.id}`, { ...x, sort_order: n })
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb"><p class="small muted grow mb0">The lifecycle of items. "Closed" statuses (e.g. Shipped) are hidden from item lists by default.</p><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Status</button></div>
    <div class="card flush">
      <div v-for="s in store.statuses" :key="s.id" class="list-item">
        <StatusChip :status="s" />
        <span class="grow small muted">{{ s.description }}<span v-if="s.is_default" class="chip tiny info"> default</span><span v-if="s.is_closed" class="chip tiny"> closed</span></span>
        <button class="btn ghost icon-only small" type="button" @click="move(s, -1)"><Icon name="arrow-up" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="move(s, 1)"><Icon name="arrow-down" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="open(s)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(s)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>
    <Modal v-if="edit" :title="edit.id ? 'Edit status' : 'New status'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Colour</label><input v-model="edit.color" type="color" class="color-input" /></div>
      </div>
      <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" :color="edit.color" /></div>
      <div class="field"><label>Description</label><input v-model="edit.description" /></div>
      <label class="check"><input v-model="edit.is_default" type="checkbox" /> Default for new items</label>
      <label class="check"><input v-model="edit.is_closed" type="checkbox" /> Closed (hide from default lists, not expected in audits)</label>
      <template #footer><button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button></template>
    </Modal>
    <Modal v-if="replaceFor" title="Status in use" @close="replaceFor = null">
      <p>Items have the status "{{ replaceFor.name }}". Move them to:</p>
      <select v-model="replaceWith"><option v-for="s in store.statuses.filter((x) => x.id !== replaceFor.id)" :key="s.id" :value="s.id">{{ s.name }}</option></select>
      <template #footer><button class="btn danger solid" type="button" @click="remove(replaceFor, replaceWith)">Move items and delete</button></template>
    </Modal>
  </div>
</template>
