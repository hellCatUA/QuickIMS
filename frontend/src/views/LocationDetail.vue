<script setup>
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AttachmentsPanel from '@/components/AttachmentsPanel.vue'
import HistoryList from '@/components/HistoryList.vue'
import Icon from '@/components/Icon.vue'
import LocationEditModal from '@/components/LocationEditModal.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import StatusChip from '@/components/StatusChip.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { del, get, patch } from '@/lib/api'
import { can, store } from '@/lib/store'
import { confirmDialog, copyText, fmtQty, fmtValue, toast, toastError } from '@/lib/ui'

const props = defineProps({ id: { type: Number, required: true } })
const router = useRouter()
const loc = ref(null)
const items = ref([])
const itemTotal = ref(0)
const recursive = ref(false)
const error = ref('')
const editing = ref(false)
const addingChild = ref(false)
const moving = ref(false)
const printing = ref(null)
const historyKey = ref(0)

async function load() {
  error.value = ''
  try {
    loc.value = await get(`/api/locations/${props.id}`)
    await loadItems()
  } catch (e) {
    error.value = e.offline ? 'Offline - location details need a connection.' : e.message
  }
}
async function loadItems() {
  const res = await get('/api/items', { location_id: props.id, recursive: recursive.value, include_closed: true, per_page: 200 })
  items.value = res.items
  itemTotal.value = res.total
}
watch(() => props.id, load, { immediate: true })
watch(recursive, loadItems)

const auditWorkflow = computed(() => store.workflows.find((w) => w.kind === 'audit' && w.is_active))
const fieldRows = computed(() => {
  if (!loc.value) return []
  return (loc.value.fields || []).filter((f) => loc.value.attributes[f.key] !== undefined && loc.value.attributes[f.key] !== '').map((f) => ({ label: f.label, value: fmtValue(loc.value.attributes[f.key]) }))
})

async function onMove(target) {
  moving.value = false
  try {
    await patch(`/api/locations/${props.id}`, { parent_id: target ? target.id : null })
    toast(target ? `Moved into ${target.path || target.name}` : 'Moved to top level', 'ok')
    load()
    historyKey.value++
  } catch (e) {
    toastError(e)
  }
}
async function toggleArchive() {
  try {
    await patch(`/api/locations/${props.id}`, { is_archived: !loc.value.is_archived })
    load()
  } catch (e) {
    toastError(e)
  }
}
async function remove() {
  if (!(await confirmDialog(`Delete ${loc.value.name}?`, 'Only empty locations can be deleted.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/locations/${props.id}`)
    router.replace(loc.value.parent_id ? `/locations/${loc.value.parent_id}` : '/locations')
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div class="page">
    <div v-if="error" class="notice warn">{{ error }}</div>
    <template v-if="loc">
      <div class="breadcrumb mb">
        <RouterLink to="/locations">Locations</RouterLink>
        <template v-for="b in loc.breadcrumb.slice(0, -1)" :key="b.id"><span>/</span><RouterLink :to="`/locations/${b.id}`">{{ b.name }}</RouterLink></template>
      </div>
      <div class="page-head">
        <TypeIcon :location-type-id="loc.type?.id" />
        <div style="flex: 1; min-width: 12rem">
          <h1 class="mb0">{{ loc.name }}</h1>
          <div class="row small" style="gap: 0.4rem; margin-top: 0.25rem">
            <span class="code-tag" style="font-size: 1rem">{{ loc.code }}</span>
            <button class="btn ghost icon-only small" type="button" @click="copyText(loc.code)"><Icon name="content-copy" size="sm" /></button>
            <span class="chip">{{ loc.type?.name || 'Location' }}</span>
            <span v-if="loc.is_archived" class="chip">Archived</span>
          </div>
        </div>
        <div class="btn-row">
          <button class="btn" type="button" @click="printing = [{ type: 'location', id: loc.id }]"><Icon name="printer" size="sm" /> Label</button>
          <RouterLink v-if="auditWorkflow && can.edit()" class="btn" :to="{ path: `/workflows/${auditWorkflow.id}`, query: { location_id: loc.id } }"><Icon name="clipboard-check" size="sm" /> Audit</RouterLink>
        </div>
      </div>
      <div v-if="can.edit()" class="btn-row mb">
        <RouterLink class="btn small primary" :to="{ path: '/items/new', query: { location_id: loc.id } }"><Icon name="plus" size="sm" /> Item here</RouterLink>
        <button class="btn small" type="button" @click="addingChild = true"><Icon name="plus" size="sm" /> Sub-location</button>
        <button class="btn small" type="button" @click="editing = true"><Icon name="pencil" size="sm" /> Edit</button>
        <button class="btn small" type="button" @click="moving = true"><Icon name="swap-horizontal" size="sm" /> Move</button>
        <button class="btn small" type="button" @click="toggleArchive"><Icon name="archive" size="sm" /> {{ loc.is_archived ? 'Restore' : 'Archive' }}</button>
        <button class="btn small danger" type="button" @click="remove"><Icon name="delete" size="sm" /> Delete</button>
      </div>

      <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); align-items: start">
        <div>
          <div v-if="loc.description || fieldRows.length" class="card">
            <p v-if="loc.description" style="white-space: pre-line">{{ loc.description }}</p>
            <dl v-if="fieldRows.length" class="props">
              <template v-for="r in fieldRows" :key="r.label"><dt>{{ r.label }}</dt><dd>{{ r.value }}</dd></template>
            </dl>
          </div>
          <div v-if="loc.children.length" class="card flush">
            <div class="card-head" style="padding: 0.75rem 1rem 0"><h3>Inside</h3><span class="muted small">{{ loc.children.length }}</span></div>
            <div class="list">
              <RouterLink v-for="c in loc.children" :key="c.id" class="list-item" :to="`/locations/${c.id}`">
                <TypeIcon :location-type-id="c.type?.id" />
                <span class="grow"><span class="title">{{ c.name }}</span><span class="sub">{{ c.code }} · {{ c.item_count }} items<template v-if="c.child_count"> · {{ c.child_count }} inside</template></span></span>
                <Icon name="chevron-right" class="muted" />
              </RouterLink>
            </div>
          </div>
          <div class="card flush">
            <div class="card-head" style="padding: 0.75rem 1rem 0">
              <h3>Items <span class="muted small">{{ itemTotal }}</span></h3>
              <label class="check small"><input v-model="recursive" type="checkbox" /> include sub-locations</label>
            </div>
            <div class="list">
              <RouterLink v-for="it in items" :key="it.id" class="list-item" :to="`/items/${it.id}`">
                <TypeIcon :type-id="it.type?.id" />
                <span class="grow"><span class="title">{{ it.name }}</span><span class="sub">{{ it.code }}<template v-if="it.tracking === 'bulk'"> · {{ fmtQty(it.quantity) }} {{ it.unit }}</template><template v-if="recursive && it.location?.id !== loc.id"> · {{ it.location?.name }}</template></span></span>
                <StatusChip :status="it.status" />
              </RouterLink>
              <div v-if="!items.length" class="empty small">Nothing here yet.</div>
            </div>
          </div>
        </div>
        <div>
          <div class="card"><h3>Photos &amp; documents</h3><AttachmentsPanel entity-type="location" :entity-id="loc.id" @changed="historyKey++" /></div>
          <div class="card"><h3>History</h3><HistoryList entity-type="location" :entity-id="loc.id" :refresh-key="historyKey" /></div>
        </div>
      </div>

      <LocationEditModal v-if="editing" :location="loc" @saved="editing = false; load(); historyKey++" @close="editing = false" />
      <LocationEditModal v-if="addingChild" :parent="{ id: loc.id, name: loc.name, path: loc.full_path }" @saved="(l) => { addingChild = false; router.push(`/locations/${l.id}`) }" @close="addingChild = false" />
      <LocationPicker v-if="moving" :title="`Move ${loc.name} into…`" allow-none :exclude-id="loc.id" @pick="onMove" @close="moving = false" />
      <PrintDialog v-if="printing" :targets="printing" @close="printing = null" />
    </template>
    <div v-else-if="!error" class="skeleton" style="height: 8rem"></div>
  </div>
</template>
