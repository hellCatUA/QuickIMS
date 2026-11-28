<script setup>
import { computed, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import StatusChip from '@/components/StatusChip.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { get, post, qs } from '@/lib/api'
import { can, categoryPath, store } from '@/lib/store'
import { confirmDialog, fmtQty, fmtRelative, toast, toastError, vLiftToasts } from '@/lib/ui'

const route = useRoute()
const router = useRouter()
const items = ref([])
const total = ref(0)
const page = ref(1)
const loading = ref(false)
const error = ref('')
const selected = ref(new Set())
const pickLocation = ref(null) // 'filter' | 'move'
const bulkStatus = ref(false)
const bulkAssign = ref(false)
const assignee = ref('')
const printTargets = ref(null)

const f = reactive({
  q: '', type_id: '', category_id: '', status_id: '', location_id: '', location_label: '', include_closed: false,
  assigned: '', archived: false, low_stock: false, sort: 'updated',
})
function fromQuery() {
  const q = route.query
  f.q = q.q || ''
  f.type_id = q.type_id || ''
  f.category_id = q.category_id || ''
  f.status_id = q.status_id || ''
  f.location_id = q.location_id || ''
  f.location_label = q.location_label || ''
  f.include_closed = q.include_closed === 'true' || !!q.status_id
  f.assigned = q.assigned || ''
  f.archived = q.archived === 'true'
  f.low_stock = !!q.low
  f.sort = q.sort || 'updated'
}
fromQuery()

const params = computed(() => ({
  q: f.q || undefined, type_id: f.type_id || undefined, category_id: f.category_id || undefined,
  status_id: f.status_id || undefined, location_id: f.location_id || undefined, include_closed: f.include_closed || undefined,
  assigned: f.assigned || undefined, archived: f.archived || undefined, low_stock: f.low_stock || undefined, sort: f.sort,
}))

async function load(reset = true) {
  loading.value = true
  error.value = ''
  if (reset) page.value = 1
  try {
    const res = await get('/api/items', { ...params.value, page: page.value, per_page: 50 })
    items.value = reset ? res.items : [...items.value, ...res.items]
    total.value = res.total
  } catch (e) {
    error.value = e.offline ? 'Offline - the item list needs a connection. Scanning still works.' : e.message
  } finally {
    loading.value = false
  }
}
let t = null
watch(f, () => {
  clearTimeout(t)
  t = setTimeout(() => {
    router.replace({ query: { ...Object.fromEntries(Object.entries({ ...params.value, location_label: f.location_label || undefined, low: f.low_stock ? 1 : undefined, low_stock: undefined }).filter(([, v]) => v !== undefined && v !== 'updated')) } })
    load()
  }, 250)
})
load()

function more() {
  page.value += 1
  load(false)
}
function toggle(id) {
  const s = new Set(selected.value)
  s.has(id) ? s.delete(id) : s.add(id)
  selected.value = s
}
function toggleAll() {
  selected.value = selected.value.size === items.value.length ? new Set() : new Set(items.value.map((i) => i.id))
}
const listFields = computed(() => {
  const t = store.itemTypes.find((x) => String(x.id) === String(f.type_id))
  return (t?.fields || []).filter((x) => x.list)
})

async function bulk(action, extra = {}) {
  try {
    const r = await post('/api/items/bulk', { ids: [...selected.value], action, ...extra })
    if (r.errors?.length) toast(`Nothing changed: ${r.errors[0].code}: ${r.errors[0].error}`, 'err')
    else toast(`${r.done} items updated`, 'ok')
    selected.value = new Set()
    load()
  } catch (e) {
    toastError(e)
  }
}
async function onPickLocation(loc) {
  const mode = pickLocation.value
  pickLocation.value = null
  if (mode === 'filter') {
    f.location_id = loc ? String(loc.id) : ''
    f.location_label = loc ? loc.path || loc.name : ''
  } else if (mode === 'move') {
    await bulk('move', { location_id: loc ? loc.id : null })
  }
}
async function archiveSelected() {
  if (await confirmDialog(`Archive ${selected.value.size} items?`, 'Archived items are hidden from lists but kept with their history.', { confirmText: 'Archive' })) bulk('archive')
}
function exportUrl() {
  return '/api/items/export.csv' + qs({ ...params.value, sort: undefined, include_closed: true })
}
function onScan(value) {
  f.q = value
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Items <span class="muted small">{{ total }}</span></h1>
      <a class="btn" :href="exportUrl()"><Icon name="download" size="sm" /> CSV</a>
      <RouterLink v-if="can.edit()" class="btn primary" to="/items/new"><Icon name="plus" size="sm" /> New</RouterLink>
    </div>

    <div class="card">
      <div class="form-grid three">
        <div class="field mb0"><ScanField v-model="f.q" placeholder="Search name, code, serial, any field…" clearable @scan="onScan" /></div>
        <div class="field mb0">
          <select v-model="f.type_id"><option value="">All types</option><option v-for="t in store.itemTypes" :key="t.id" :value="String(t.id)">{{ t.name }}</option></select>
        </div>
        <div class="field mb0">
          <select v-model="f.status_id"><option value="">Open statuses</option><option v-for="s in store.statuses" :key="s.id" :value="String(s.id)">{{ s.name }}</option></select>
        </div>
      </div>
      <div class="row wrap mt">
        <select v-model="f.category_id" style="width: auto"><option value="">All categories</option><option v-for="c in store.categories" :key="c.id" :value="String(c.id)">{{ categoryPath(c.id) }}</option></select>
        <button class="btn small" type="button" @click="pickLocation = 'filter'"><Icon name="map-marker" size="sm" /> {{ f.location_label || 'Any location' }}</button>
        <button v-if="f.location_id" class="btn ghost small" type="button" @click="f.location_id = ''; f.location_label = ''"><Icon name="close" size="sm" /></button>
        <select v-model="f.assigned" style="width: auto"><option value="">Handed out or not</option><option value="true">Handed out</option><option value="false">In house</option></select>
        <label class="check small"><input v-model="f.include_closed" type="checkbox" /> Closed statuses</label>
        <label class="check small"><input v-model="f.low_stock" type="checkbox" /> Low stock</label>
        <label class="check small"><input v-model="f.archived" type="checkbox" /> Archived</label>
        <span class="spacer"></span>
        <select v-model="f.sort" style="width: auto"><option value="updated">Recently changed</option><option value="created">Newest</option><option value="name">Name</option><option value="code">Code</option></select>
      </div>
    </div>

    <div v-if="error" class="notice warn">{{ error }}</div>

    <div class="card flush">
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th v-if="can.edit()" style="width: 36px"><input type="checkbox" :checked="items.length && selected.size === items.length" @change="toggleAll" /></th>
              <th>Item</th>
              <th class="hide-mobile">Status</th>
              <th class="hide-mobile">Location</th>
              <th v-for="lf in listFields" :key="lf.key" class="hide-mobile">{{ lf.label }}</th>
              <th class="hide-mobile">Changed</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="it in items" :key="it.id" class="clickable" @click="router.push(`/items/${it.id}`)">
              <td v-if="can.edit()" @click.stop><input type="checkbox" :checked="selected.has(it.id)" @change="toggle(it.id)" /></td>
              <td>
                <div class="row">
                  <TypeIcon :type-id="it.type?.id" />
                  <div style="min-width: 0">
                    <div class="strong truncate">{{ it.name }}</div>
                    <div class="small muted">
                      <span class="code-tag">{{ it.code }}</span>
                      <span v-if="it.tracking === 'bulk'"> · {{ fmtQty(it.quantity) }} {{ it.unit }}</span>
                      <span v-if="it.low_stock" class="chip warn tiny">low</span>
                      <span v-if="it.assignee"> · <Icon name="account" size="sm" /> {{ it.assignee.name }}</span>
                      <span class="hide-desktop"> · <StatusChip :status="it.status" /></span>
                    </div>
                  </div>
                </div>
              </td>
              <td class="hide-mobile"><StatusChip :status="it.status" /></td>
              <td class="hide-mobile small">{{ it.location?.path || '—' }}</td>
              <td v-for="lf in listFields" :key="lf.key" class="hide-mobile small">{{ it.attributes[lf.key] }}</td>
              <td class="hide-mobile small muted">{{ fmtRelative(it.updated_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="loading" class="skeleton" style="height: 3rem; margin: 0.5rem"></div>
      <div v-else-if="!items.length" class="empty"><Icon name="cube-outline" class="icon" /><p>No items match.</p></div>
      <div v-if="items.length < total && !loading" style="padding: 0.75rem"><button class="btn block" type="button" @click="more">Load more ({{ total - items.length }})</button></div>
    </div>

    <div v-if="selected.size" v-lift-toasts class="selbar">
      <strong>{{ selected.size }} selected</strong>
      <button class="btn small" type="button" @click="pickLocation = 'move'"><Icon name="swap-horizontal" size="sm" /> Move</button>
      <button class="btn small" type="button" @click="bulkStatus = true"><Icon name="check-circle" size="sm" /> Status</button>
      <button class="btn small" type="button" @click="bulkAssign = true"><Icon name="account-arrow-right" size="sm" /> Hand out</button>
      <button class="btn small" type="button" @click="bulk('return')"><Icon name="account-arrow-left" size="sm" /> Return</button>
      <button class="btn small" type="button" @click="printTargets = [...selected].map((id) => ({ type: 'item', id }))"><Icon name="printer" size="sm" /> Labels</button>
      <button class="btn small" type="button" @click="archiveSelected"><Icon name="archive" size="sm" /> Archive</button>
      <button class="btn small" type="button" @click="selected = new Set()"><Icon name="close" size="sm" /></button>
    </div>

    <LocationPicker v-if="pickLocation" :allow-none="true" :title="pickLocation === 'move' ? 'Move selected items to…' : 'Filter by location'" @pick="onPickLocation" @close="pickLocation = null" />
    <Modal v-if="bulkStatus" title="Set status" @close="bulkStatus = false">
      <div class="list">
        <button v-for="s in store.statuses" :key="s.id" class="list-item clickable" type="button" style="border: 0; background: none; text-align: left" @click="bulkStatus = false; bulk('status', { status_id: s.id })">
          <StatusChip :status="s" />
        </button>
      </div>
    </Modal>
    <Modal v-if="bulkAssign" title="Hand out to" @close="bulkAssign = false">
      <input v-model="assignee" placeholder="Name" autofocus />
      <template #footer><button class="btn primary" type="button" :disabled="!assignee.trim()" @click="bulkAssign = false; bulk('assign', { assignee_name: assignee })">Hand out</button></template>
    </Modal>
    <PrintDialog v-if="printTargets" :targets="printTargets" @close="printTargets = null" />
  </div>
</template>
