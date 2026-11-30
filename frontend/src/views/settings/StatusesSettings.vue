<script setup>
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import StatusChip from '@/components/StatusChip.vue'
import { del, post, put } from '@/lib/api'
import { find, loadBootstrap, store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

// The template the "Add the RMA 32×40 template" button adds (preset rma40, backend labels/presets.py).
const RMA_TEMPLATE = 'Item RMA 32x40 - 40 mm roll'

const edit = ref(null)
const replaceFor = ref(null)
const replaceWith = ref(null)
const addingRma = ref(false)
// templates a status can print: item and "any" templates (the server refuses the others)
const itemTemplates = computed(() => store.templates.filter((t) => t.target === 'item' || t.target === 'any'))
const hasRma = computed(() => store.templates.some((t) => t.name === RMA_TEMPLATE))
/** "Item RMA 32x40 - 40 mm roll" -> "Item RMA 32x40": the name without its roll note, for the list chip. */
const shortName = (name) => String(name || '').split(' - ')[0]
const templateName = (id) => (id === null || id === undefined ? '' : find.template(id)?.name || '')

function open(s) {
  edit.value = s
    ? { label_template_id: null, ...s }
    : { name: '', color: '#2563eb', icon: '', description: '', sort_order: store.statuses.length, is_default: false, is_closed: false, label_template_id: null }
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
/** Add the RMA 32×40 template (safe to call again) and choose it for this status; Save keeps the choice. */
async function addRma() {
  addingRma.value = true
  try {
    const r = await post('/api/label-templates/presets', { preset: 'rma40' })
    await loadBootstrap()
    const t = (r.templates || []).find((x) => x.name === RMA_TEMPLATE) || store.templates.find((x) => x.name === RMA_TEMPLATE)
    if (t && edit.value) edit.value.label_template_id = t.id
    toast(r.created?.length ? `Added “${RMA_TEMPLATE}”` : `“${RMA_TEMPLATE}” is already there`, 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    addingRma.value = false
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
        <span class="grow st-main">
          <StatusChip :status="s" />
          <span v-if="s.description" class="small muted st-desc">{{ s.description }}</span>
          <span v-if="s.is_default" class="chip tiny info">default</span>
          <span v-if="s.is_closed" class="chip tiny">closed</span>
          <span v-if="templateName(s.label_template_id)" class="chip tiny st-label" data-testid="status-label-chip" :title="templateName(s.label_template_id)"><span class="st-label-text">label: {{ shortName(templateName(s.label_template_id)) }}</span></span>
        </span>
        <button class="btn ghost icon-only small" type="button" @click="move(s, -1)"><Icon name="arrow-up" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="move(s, 1)"><Icon name="arrow-down" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="open(s)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(s)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>
    <Modal v-if="edit" :title="edit.id ? 'Edit status' : 'New status'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Color</label><input v-model="edit.color" type="color" class="color-input" /></div>
      </div>
      <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" :color="edit.color" /></div>
      <div class="field"><label>Description</label><input v-model="edit.description" /></div>
      <div class="field">
        <label for="st-template">Label template</label>
        <select id="st-template" v-model="edit.label_template_id" data-testid="status-template">
          <option :value="null">Automatic (category or type)</option>
          <option v-for="t in itemTemplates" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
        <span class="help">Items with this status print this label, for example an RMA label. A template chosen in the print dialog or in a workflow still wins.</span>
        <button v-if="!hasRma" class="btn small st-rma" type="button" :disabled="addingRma" data-testid="add-rma-template" @click="addRma">
          <Icon name="plus" size="sm" /> Add the RMA 32×40 template
        </button>
      </div>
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

<style scoped>
/* the status and its chips wrap onto a second line on a phone instead of running under the buttons */
.st-main { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.45rem; min-width: 0; }
.st-desc { min-width: 0; overflow-wrap: anywhere; }
.st-label { min-width: 0; overflow: hidden; }
.st-label-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.st-rma { align-self: flex-start; margin-top: 0.4rem; }
</style>
