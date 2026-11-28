<script setup>
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import { del, get, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const KINDS = {
  receive: 'Receive - create new items',
  transition: 'Change status / location / hand-over (Install, RMA, Ship, Check out…)',
  move: 'Move - scan a destination, then items',
  audit: 'Audit - count a shelf or box',
  adjust: 'Quantity - take out / add stock',
}
const edit = ref(null)
const defaults = ref(null)
const pickFixed = ref(false)
const fixedLabel = ref('')

async function open(w, kind = 'receive') {
  if (!defaults.value) defaults.value = (await get('/api/workflows/defaults')).defaults
  edit.value = w
    ? JSON.parse(JSON.stringify(w))
    : { name: '', description: '', icon: 'play', color: '#0b6bcb', kind, options: JSON.parse(JSON.stringify(defaults.value[kind])), is_active: true, sort_order: store.workflows.length }
  fixedLabel.value = edit.value.options.location?.location_id ? `#${edit.value.options.location.location_id}` : ''
}
function changeKind(kind) {
  edit.value.kind = kind
  edit.value.options = JSON.parse(JSON.stringify(defaults.value[kind]))
}
async function save() {
  try {
    const { id, ...body } = edit.value
    if (id) await put(`/api/workflows/${id}`, body)
    else await post('/api/workflows', body)
    edit.value = null
    await loadBootstrap()
    toast('Workflow saved', 'ok')
  } catch (e) {
    toastError(e)
  }
}
async function remove(w) {
  if (!(await confirmDialog(`Delete workflow ${w.name}?`, 'History entries keep working.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/workflows/${w.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
function toggleId(list, id) {
  const i = list.indexOf(id)
  i >= 0 ? list.splice(i, 1) : list.push(id)
}
function addPrompt() {
  edit.value.options.prompts.push({ key: '', label: '', type: 'text', target: 'attribute', identifier_kind: '', scope: 'batch', required: false, options: [] })
}
function promptLabel(p, v) {
  p.label = v
  if (!p._keyEdited) p.key = v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'p_$1')
}
const o = computed(() => edit.value?.options)
</script>

<template>
  <div>
    <div class="row mb">
      <p class="small muted grow mb0">Workflows are the buttons people use on the floor. Each one is a kind with options - create as many variants as you need (e.g. "Receive laptops", "Ship to customer").</p>
      <button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Workflow</button>
    </div>
    <div class="card flush">
      <div v-for="w in store.workflows" :key="w.id" class="list-item">
        <span class="type-icon" :style="{ background: (w.color || '#0b6bcb') + '22', color: w.color }"><Icon :name="w.icon || 'play'" size="sm" /></span>
        <span class="grow"><span class="title">{{ w.name }}<span v-if="!w.is_active" class="chip tiny">off</span></span><span class="sub">{{ KINDS[w.kind] }}</span></span>
        <button class="btn ghost icon-only small" type="button" @click="open(w)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(w)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>

    <Modal v-if="edit" wide :title="edit.id ? `Workflow: ${edit.name}` : 'New workflow'" @close="edit = null">
      <div class="form-grid three">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" :color="edit.color" /></div>
        <div class="field"><label>Colour</label><input v-model="edit.color" type="color" class="color-input" /></div>
      </div>
      <div class="field"><label>Description (shown on the button)</label><input v-model="edit.description" /></div>
      <div class="field"><label>Kind</label>
        <select :value="edit.kind" :disabled="!!edit.id" @change="changeKind($event.target.value)"><option v-for="(l, k) in KINDS" :key="k" :value="k">{{ l }}</option></select>
      </div>

      <fieldset v-if="'item_type_ids' in o">
        <legend>Item types (none ticked = all)</legend>
        <div class="row wrap"><label v-for="t in store.itemTypes" :key="t.id" class="check small"><input type="checkbox" :checked="o.item_type_ids.includes(t.id)" @change="toggleId(o.item_type_ids, t.id)" /> {{ t.name }}</label></div>
      </fieldset>
      <fieldset v-if="'from_status_ids' in o">
        <legend>Only items currently in (none ticked = any status)</legend>
        <div class="row wrap"><label v-for="s in store.statuses" :key="s.id" class="check small"><input type="checkbox" :checked="o.from_status_ids.includes(s.id)" @change="toggleId(o.from_status_ids, s.id)" /> {{ s.name }}</label></div>
      </fieldset>

      <div class="form-grid two">
        <div v-if="'status_id' in o && edit.kind !== 'audit'" class="field">
          <label>{{ edit.kind === 'receive' ? 'Status of new items' : 'Set status to' }}</label>
          <select v-model="o.status_id"><option :value="null">{{ edit.kind === 'receive' ? 'Type default' : 'Keep current status' }}</option><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <div v-if="o.location" class="field">
          <label>Location</label>
          <select v-model="o.location.mode">
            <option v-if="edit.kind === 'transition'" value="keep">Keep where it is</option>
            <option value="ask">Ask (scan or choose)</option>
            <option value="fixed">Always the same location</option>
            <option v-if="edit.kind === 'transition'" value="clear">Remove location (left the building)</option>
            <option v-if="edit.kind === 'receive' || edit.kind === 'adjust'" value="none">Do not ask</option>
          </select>
          <button v-if="o.location.mode === 'fixed'" class="btn small mt" type="button" @click="pickFixed = true"><Icon name="map-marker" size="sm" /> {{ fixedLabel || 'Choose location' }}</button>
        </div>
        <template v-if="edit.kind === 'receive'">
          <div class="field"><label>QuickIMS label</label>
            <select v-model="o.code"><option value="ask">Scan a pre-printed label, or generate</option><option value="scan">Always scan a pre-printed label</option><option value="auto">Always generate</option></select>
          </div>
          <div class="field"><label>Type fields in the form</label>
            <select v-model="o.type_fields"><option value="all">All</option><option value="required">Only required</option><option value="none">None</option></select>
          </div>
          <div class="field"><label>Print label after saving</label>
            <select v-model="o.print.mode"><option value="auto">Automatically (on the device's label printer)</option><option value="ask">Ask</option><option value="none">No</option></select>
          </div>
          <div class="field"><label>Label template</label>
            <select v-model="o.print.template_id"><option :value="null">Type default</option><option v-for="t in store.templates" :key="t.id" :value="t.id">{{ t.name }}</option></select>
          </div>
          <label class="check"><input v-model="o.merge_stock" type="checkbox" /> Add quantity to existing stock at the same place</label>
        </template>
        <template v-if="edit.kind === 'transition'">
          <div class="field"><label>Person</label>
            <select v-model="o.assignee"><option value="keep">Do not change</option><option value="set">Ask who receives it (check out)</option><option value="clear">Take back (check in)</option></select>
          </div>
          <div v-if="o.assignee === 'set'" class="field"><label>Return within (days)</label><input v-model.number="o.due_days" type="number" min="0" /></div>
          <div class="field"><label>Note</label><select v-model="o.note"><option value="optional">Optional</option><option value="required">Required</option><option value="none">No note</option></select></div>
        </template>
        <template v-if="edit.kind === 'move'">
          <label class="check"><input v-model="o.allow_locations" type="checkbox" /> Boxes/shelves can be moved too</label>
          <label class="check"><input v-model="o.ask_quantity" type="checkbox" /> Ask how many for quantity items</label>
        </template>
        <template v-if="edit.kind === 'audit'">
          <label class="check"><input v-model="o.recursive" type="checkbox" /> Include sub-locations</label>
          <label class="check"><input v-model="o.count_quantities" type="checkbox" /> Count quantities (scan each piece)</label>
          <div class="field"><label>Items found elsewhere</label><select v-model="o.move_unexpected"><option value="ask">Ask to move them here</option><option value="always">Always move here</option><option value="never">Never move</option></select></div>
          <div class="field"><label>Suggest status for missing items</label><select v-model="o.missing_status_id"><option :value="null">None</option><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select></div>
        </template>
        <template v-if="edit.kind === 'adjust'">
          <div class="field"><label>Action</label><select v-model="o.mode"><option value="remove">Take out</option><option value="add">Add</option><option value="set">Set counted quantity</option></select></div>
          <div class="field"><label>Note</label><select v-model="o.note"><option value="optional">Optional</option><option value="required">Required</option><option value="none">No note</option></select></div>
        </template>
      </div>

      <template v-if="'prompts' in o">
        <h3 class="mt">Questions</h3>
        <p class="small muted">Extra data to ask for. "Once" = asked once for the whole batch (e.g. the parcel's tracking number), "Per item" = for each item.</p>
        <div v-for="(p, i) in o.prompts" :key="i" class="card" style="padding: 0.75rem">
          <div class="form-grid three">
            <div class="field"><label>Question</label><input :value="p.label" @input="promptLabel(p, $event.target.value)" /></div>
            <div class="field"><label>Key</label><input v-model="p.key" class="mono" @input="p._keyEdited = true" /></div>
            <div class="field"><label>Answer type</label>
              <select v-model="p.type"><option value="text">Text</option><option value="textarea">Long text</option><option value="code">Scanned code</option><option value="number">Number</option><option value="date">Date</option><option value="select">Choice</option></select>
            </div>
            <div class="field"><label>Store as</label>
              <select v-model="p.target"><option value="attribute">Field on the item</option><option value="identifier">Searchable code (tracking no…)</option><option value="note">History note only</option></select>
            </div>
            <div v-if="p.target === 'identifier'" class="field"><label>Code kind</label><input v-model="p.identifier_kind" placeholder="tracking" /></div>
            <div class="field"><label>Asked</label><select v-model="p.scope"><option value="batch">Once</option><option value="item">Per item</option></select></div>
          </div>
          <div v-if="p.type === 'select'" class="field"><label>Options (comma separated)</label><input :value="(p.options || []).join(', ')" @change="p.options = $event.target.value.split(',').map((s) => s.trim()).filter(Boolean)" /></div>
          <div class="row"><label class="check"><input v-model="p.required" type="checkbox" /> Required</label><span class="spacer"></span><button class="btn ghost small" type="button" @click="o.prompts.splice(i, 1)"><Icon name="delete" size="sm" /> Remove</button></div>
        </div>
        <button class="btn small" type="button" @click="addPrompt"><Icon name="plus" size="sm" /> Add question</button>
      </template>

      <div class="mt"><label class="check"><input v-model="edit.is_active" type="checkbox" /> Active</label></div>
      <template #footer><button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button></template>
      <LocationPicker v-if="pickFixed" @pick="o.location.location_id = $event.id; fixedLabel = $event.path || $event.name; pickFixed = false" @close="pickFixed = false" />
    </Modal>
  </div>
</template>
