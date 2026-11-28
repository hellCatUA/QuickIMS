<script setup>
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AttachmentsPanel from '@/components/AttachmentsPanel.vue'
import HistoryList from '@/components/HistoryList.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import StatusChip from '@/components/StatusChip.vue'
import TrackingChip from '@/components/TrackingChip.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { del, get, patch, post } from '@/lib/api'
import { localItem, locationPath } from '@/lib/offline/codeindex'
import { can, store } from '@/lib/store'
import { detectTracking } from '@/lib/tracking'
import { confirmDialog, copyText, fmtDate, fmtQty, fmtValue, toast, toastError } from '@/lib/ui'

const props = defineProps({ id: { type: Number, required: true } })
const router = useRouter()
const item = ref(null)
const error = ref('')
const historyKey = ref(0)
const moving = ref(false)
const printing = ref(false)
const statusOpen = ref(false)
const assignOpen = ref(false)
const assignee = ref('')
const dueDate = ref('')
const codeOpen = ref(false)
const newCode = ref({ kind: 'serial', value: '' })
const qtyDelta = ref(1)

async function load() {
  error.value = ''
  try {
    item.value = await get(`/api/items/${props.id}`)
  } catch (e) {
    if (e.offline) {
      const local = localItem(props.id)
      error.value = 'Offline - showing what this device knows.'
      item.value = local
        ? { ...local, offlineOnly: true, location: local.location_id ? { path: locationPath(local.location_id) } : null, status: { id: local.status_id }, type: { id: local.type_id }, identifiers: [], fields: [], attributes: {} }
        : null
    } else error.value = e.message
  }
}
watch(() => props.id, load, { immediate: true })

const fieldRows = computed(() => {
  if (!item.value) return []
  const defs = item.value.fields || []
  const known = new Set(defs.map((f) => f.key))
  const rows = defs.filter((f) => item.value.attributes[f.key] !== undefined && item.value.attributes[f.key] !== '').map((f) => ({ label: f.label, value: fmtValue(item.value.attributes[f.key]), unit: f.unit, key: f.key }))
  for (const [k, v] of Object.entries(item.value.attributes || {})) if (!known.has(k)) rows.push({ label: k, value: fmtValue(v), adhoc: true, key: k })
  return rows
})
const trackingOf = (ident) => (ident.kind === 'tracking' ? detectTracking(ident.value)[0] || { carrier: ident.carrier || 'other', carrier_name: ident.carrier || 'Tracking', tracking_number: ident.value, format_name: '', strength: 'strong', url: null } : null)

async function change(body, msg) {
  try {
    item.value = await patch(`/api/items/${props.id}`, body)
    historyKey.value++
    if (msg) toast(msg, 'ok')
  } catch (e) {
    toastError(e)
  }
}
function onMove(loc) {
  moving.value = false
  change({ location_id: loc ? loc.id : null }, loc ? `Moved to ${loc.path || loc.name}` : 'Location cleared')
}
function setStatus(s) {
  statusOpen.value = false
  change({ status_id: s.id }, `Status: ${s.name}`)
}
function handOut() {
  assignOpen.value = false
  change({ assignee_name: assignee.value, due_at: dueDate.value ? `${dueDate.value}T17:00:00` : null }, `Handed to ${assignee.value}`)
}
async function addCode() {
  try {
    item.value = await post(`/api/items/${props.id}/identifiers`, newCode.value)
    codeOpen.value = false
    newCode.value = { kind: 'serial', value: '' }
    historyKey.value++
  } catch (e) {
    toastError(e)
  }
}
async function removeCode(ident) {
  if (!(await confirmDialog('Remove code?', `${ident.kind}: ${ident.value}`, { confirmText: 'Remove', danger: true }))) return
  try {
    await del(`/api/identifiers/${ident.id}`)
    await load()
    historyKey.value++
  } catch (e) {
    toastError(e)
  }
}
async function remove() {
  if (!(await confirmDialog('Delete this item permanently?', 'History entries stay, but the item, its codes and attachments are removed. Archiving is usually better.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/items/${props.id}`)
    toast('Item deleted', 'ok')
    router.replace('/items')
  } catch (e) {
    toastError(e)
  }
}
function onNewCodeScan(v) {
  const t = detectTracking(v)
  if (t.length && t[0].strength !== 'weak') newCode.value.kind = 'tracking'
}
</script>

<template>
  <div class="page">
    <div v-if="error" class="notice warn">{{ error }}</div>
    <template v-if="item">
      <div class="page-head">
        <TypeIcon :type-id="item.type?.id" />
        <div style="flex: 1; min-width: 12rem">
          <h1 class="mb0">{{ item.name }}</h1>
          <div class="row wrap small" style="gap: 0.4rem; margin-top: 0.25rem">
            <span class="code-tag" style="font-size: 1rem">{{ item.code }}</span>
            <button class="btn ghost icon-only small" type="button" title="Copy code" @click="copyText(item.code)"><Icon name="content-copy" size="sm" /></button>
            <StatusChip :status="item.status" />
            <span v-if="item.low_stock" class="chip warn">Low stock</span>
            <span v-if="item.is_archived" class="chip">Archived</span>
          </div>
        </div>
        <div v-if="can.edit() && !item.offlineOnly" class="btn-row">
          <RouterLink class="btn" :to="`/items/${item.id}/edit`"><Icon name="pencil" size="sm" /> Edit</RouterLink>
          <button class="btn" type="button" @click="printing = true"><Icon name="printer" size="sm" /> Label</button>
        </div>
      </div>

      <div v-if="can.edit() && !item.offlineOnly" class="btn-row mb">
        <button class="btn small" type="button" @click="moving = true"><Icon name="swap-horizontal" size="sm" /> Move</button>
        <button class="btn small" type="button" @click="statusOpen = true"><Icon name="check-circle" size="sm" /> Status</button>
        <button v-if="!item.assignee" class="btn small" type="button" @click="assignOpen = true; assignee = ''"><Icon name="account-arrow-right" size="sm" /> Hand out</button>
        <button v-else class="btn small" type="button" @click="change({ assignee_name: null }, 'Returned')"><Icon name="account-arrow-left" size="sm" /> Return</button>
        <button class="btn small" type="button" @click="codeOpen = true"><Icon name="barcode" size="sm" /> Add code</button>
        <button class="btn small" type="button" @click="change({ is_archived: !item.is_archived }, item.is_archived ? 'Restored' : 'Archived')"><Icon name="archive" size="sm" /> {{ item.is_archived ? 'Restore' : 'Archive' }}</button>
        <button v-if="can.admin()" class="btn small danger" type="button" @click="remove"><Icon name="delete" size="sm" /> Delete</button>
      </div>

      <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); align-items: start">
        <div>
          <div class="card">
            <dl class="props">
              <dt>Type</dt><dd>{{ item.type?.name || store.itemTypes.find((t) => t.id === item.type?.id)?.name || '—' }}</dd>
              <dt>Category</dt><dd>{{ item.category?.path || '—' }}</dd>
              <dt>Location</dt>
              <dd>
                <span v-if="item.location_breadcrumb?.length" class="breadcrumb">
                  <template v-for="(b, i) in item.location_breadcrumb" :key="b.id"><span v-if="i">/</span><RouterLink :to="`/locations/${b.id}`">{{ b.name }}</RouterLink></template>
                </span>
                <span v-else>{{ item.location?.path || '—' }}</span>
              </dd>
              <template v-if="item.tracking === 'bulk'">
                <dt>Quantity</dt>
                <dd class="row wrap">
                  <strong>{{ fmtQty(item.quantity) }} {{ item.unit }}</strong>
                  <template v-if="can.edit() && !item.offlineOnly">
                    <input v-model.number="qtyDelta" type="number" min="0" step="any" style="width: 5rem; min-height: 30px" />
                    <button class="btn small" type="button" @click="change({ quantity: Math.max(0, item.quantity - qtyDelta) }, 'Quantity updated')">−</button>
                    <button class="btn small" type="button" @click="change({ quantity: item.quantity + qtyDelta }, 'Quantity updated')">+</button>
                  </template>
                </dd>
              </template>
              <template v-if="item.assignee">
                <dt>Handed to</dt>
                <dd>{{ item.assignee.name }} <span class="muted small">since {{ fmtDate(item.assignee.assigned_at, false) }}<template v-if="item.assignee.due_at"> · due {{ fmtDate(item.assignee.due_at, false) }}</template></span></dd>
              </template>
              <dt>Status since</dt><dd>{{ fmtDate(item.status_changed_at) || '—' }}</dd>
              <dt>Created</dt><dd>{{ fmtDate(item.created_at) }}<span v-if="item.created_by" class="muted"> · {{ item.created_by }}</span></dd>
            </dl>
            <p v-if="item.notes" class="mt" style="white-space: pre-line">{{ item.notes }}</p>
          </div>

          <div v-if="fieldRows.length" class="card">
            <h3>Details</h3>
            <dl class="props">
              <template v-for="r in fieldRows" :key="r.key">
                <dt>{{ r.label }}<span v-if="r.adhoc" class="tiny"> *</span></dt>
                <dd>{{ r.value }} <span v-if="r.unit" class="muted">{{ r.unit }}</span></dd>
              </template>
            </dl>
          </div>

          <div class="card">
            <h3>Codes</h3>
            <div class="list">
              <div class="list-item" style="padding-left: 0; padding-right: 0">
                <span class="chip info">QuickIMS</span><span class="grow mono">{{ item.code }}</span>
              </div>
              <div v-for="i in item.identifiers" :key="i.id" class="list-item" style="padding-left: 0; padding-right: 0">
                <template v-if="i.kind === 'tracking'"><span class="grow"><TrackingChip :t="trackingOf(i)" /></span></template>
                <template v-else><span class="chip">{{ i.kind }}</span><span class="grow mono truncate">{{ i.value }}</span></template>
                <span v-if="i.source !== 'manual'" class="tiny muted">from field</span>
                <button v-else-if="can.edit()" class="btn ghost icon-only small" type="button" title="Remove" @click="removeCode(i)"><Icon name="close" size="sm" /></button>
              </div>
            </div>
          </div>
        </div>

        <div>
          <div v-if="!item.offlineOnly" class="card">
            <h3>Photos &amp; documents</h3>
            <AttachmentsPanel entity-type="item" :entity-id="item.id" @changed="historyKey++" />
          </div>
          <div v-if="!item.offlineOnly" class="card">
            <h3>History</h3>
            <HistoryList entity-type="item" :entity-id="item.id" :refresh-key="historyKey" />
          </div>
        </div>
      </div>

      <LocationPicker v-if="moving" :title="`Move ${item.name} to…`" allow-none @pick="onMove" @close="moving = false" />
      <PrintDialog v-if="printing" :targets="[{ type: 'item', id: item.id }]" @printed="historyKey++" @close="printing = false" />
      <Modal v-if="statusOpen" title="Change status" @close="statusOpen = false">
        <div class="list">
          <button v-for="s in store.statuses" :key="s.id" class="list-item clickable" type="button" style="border: 0; background: none; text-align: left" @click="setStatus(s)">
            <StatusChip :status="s" /><span class="grow small muted">{{ s.description }}</span><Icon v-if="item.status?.id === s.id" name="check" />
          </button>
        </div>
      </Modal>
      <Modal v-if="assignOpen" title="Hand out to a person" @close="assignOpen = false">
        <div class="field"><label>Name</label><input v-model="assignee" list="people" autofocus /></div>
        <div class="field"><label>Return by (optional)</label><input v-model="dueDate" type="date" /></div>
        <template #footer><button class="btn primary" type="button" :disabled="!assignee.trim()" @click="handOut">Hand out</button></template>
      </Modal>
      <Modal v-if="codeOpen" title="Add a code" @close="codeOpen = false">
        <div class="field">
          <label>Kind</label>
          <select v-model="newCode.kind">
            <option value="serial">Serial number</option><option value="gtin">EAN / UPC</option><option value="asset">Asset tag</option>
            <option value="mac">MAC address</option><option value="imei">IMEI</option><option value="mpn">Part number</option>
            <option value="tracking">Tracking number</option><option value="other">Other</option>
          </select>
        </div>
        <div class="field"><label>Code</label><ScanField v-model="newCode.value" code-mode autofocus @scan="onNewCodeScan" @enter="addCode" /></div>
        <template #footer><button class="btn primary" type="button" :disabled="!newCode.value.trim()" @click="addCode">Add</button></template>
      </Modal>
    </template>
    <div v-else-if="!error" class="skeleton" style="height: 8rem"></div>
  </div>
</template>
