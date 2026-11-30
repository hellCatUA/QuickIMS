<script setup>
// Free mode ("counter"): scan anything, see every code once with how many times it was
// scanned, whether QuickIMS knows it, its type/category/status/location. The list survives
// reloads and works offline. Act on it: export, print labels, move, change status, audit.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CameraScanner from '@/components/CameraScanner.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import StatusChip from '@/components/StatusChip.vue'
import TrackingChip from '@/components/TrackingChip.vue'
import { normalizeCode } from '@/lib/codes'
import { lookupCode } from '@/lib/lookup'
import { submitOp } from '@/lib/offline/queue'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { can, categoryPath, find, store } from '@/lib/store'
import { writeLocalJSON } from '@/lib/storage'
import { confirmDialog, downloadBlob, feedback, fmtDate, toast } from '@/lib/ui'

const KEY = 'qims.freemode'
const rows = ref(load())
const filter = ref('all')
const camera = ref(false)
const manual = ref('')
const picking = ref(null) // 'move' | 'audit'
const statusFor = ref(false)
const printTargets = ref(null)
const auditResult = ref(null)
const working = ref(false)

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '[]')
  } catch {
    return []
  }
}
watch(rows, (v) => writeLocalJSON(KEY, v), { deep: true })

function describe(res) {
  const m = res.matches?.[0]
  if (!m) return null
  if (m.entity_type === 'item') {
    const it = m.item
    return {
      entity_type: 'item', id: m.id, code: it.code, name: it.name, type_id: it.type?.id, status_id: it.status?.id,
      category_id: it.category?.id ?? find.type(it.type?.id)?.category_id, location: it.location?.path || it.location?.name || '',
      quantity: it.quantity, more: res.matches.length - 1, via: m.identifier_kind || null,
    }
  }
  if (m.entity_type === 'location') return { entity_type: 'location', id: m.id, code: m.location.code, name: m.location.name, location: m.location.path }
  return { entity_type: 'item_type', id: m.id, name: find.type(m.id)?.name || 'Product', type_id: m.id }
}

// A repeat is counted (+1) as always. Its sound is "Already scanned" (This device → Feedback), except where scanning again
// is how things are counted: an item or product counted by quantity, and a product barcode or part number (the same on
// every box of a model; never a double, design principle 7).
const PRODUCT_KINDS = new Set(['gtin', 'mpn'])
function countedByRepeats(match) {
  if (!match) return false
  if (match.entity_type === 'item_type') return true
  if (match.entity_type !== 'item') return false
  return find.type(match.type_id)?.tracking === 'bulk' || PRODUCT_KINDS.has(match.via)
}

async function add(value, source = '') {
  const key = normalizeCode(value)
  const row = rows.value.find((r) => r.key === key)
  const now = new Date().toISOString()
  if (row) {
    row.count += 1
    row.lastAt = now
    rows.value = [row, ...rows.value.filter((r) => r !== row)]
    if (countedByRepeats(row.match)) feedback.ok()
    else doubleScan('count', source, 'ok')
    return
  }
  const fresh = { key, raw: value, count: 1, firstAt: now, lastAt: now, match: null, tracking: [], pending: true }
  rows.value = [fresh, ...rows.value]
  try {
    const res = await lookupCode(value)
    const r = rows.value.find((x) => x.key === key)
    if (r) {
      r.match = describe(res)
      r.tracking = res.tracking || []
      r.pending = false
      r.offline = !!res.offline
    }
    r?.match ? feedback.ok() : feedback.warn()
  } catch {
    const r = rows.value.find((x) => x.key === key)
    if (r) r.pending = false
    feedback.warn()
  }
}

let off = null
onMounted(() => (off = onScan(({ value, source }) => add(value, source), { allowRepeat: true })))
onBeforeUnmount(() => off?.())

const shown = computed(() =>
  rows.value.filter((r) => (filter.value === 'known' ? r.match : filter.value === 'new' ? !r.match && !r.pending : true)),
)
const totals = computed(() => ({
  codes: rows.value.length,
  scans: rows.value.reduce((a, r) => a + r.count, 0),
  known: rows.value.filter((r) => r.match).length,
  unknown: rows.value.filter((r) => !r.match && !r.pending).length,
}))
const knownItems = computed(() => rows.value.filter((r) => r.match?.entity_type === 'item'))

function bump(r, d) {
  r.count = Math.max(0, r.count + d)
  if (r.count === 0) rows.value = rows.value.filter((x) => x !== r)
}
async function clearAll() {
  if (await confirmDialog('Clear the list?', `${totals.value.codes} codes will be removed from this device.`, { confirmText: 'Clear', danger: true })) rows.value = []
}
async function refreshUnknown() {
  for (const r of rows.value.filter((x) => !x.match)) {
    const res = await lookupCode(r.raw).catch(() => null)
    if (res) {
      r.match = describe(res)
      r.tracking = res.tracking || []
      r.offline = !!res.offline
    }
  }
}

function exportCsv() {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
  const lines = [['code', 'count', 'known', 'name', 'internal_code', 'type', 'category', 'status', 'location', 'tracking', 'first_scan', 'last_scan'].join(',')]
  for (const r of rows.value) {
    const m = r.match
    lines.push([
      r.raw, r.count, m ? 'yes' : 'no', m?.name, m?.code, find.type(m?.type_id)?.name, categoryPath(m?.category_id),
      find.status(m?.status_id)?.name, m?.location, r.tracking?.[0] ? `${r.tracking[0].carrier} ${r.tracking[0].tracking_number}` : '',
      r.firstAt, r.lastAt,
    ].map(esc).join(','))
  }
  downloadBlob(new Blob(['﻿' + lines.join('\n')], { type: 'text/csv' }), `quickims-count-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.csv`)
}

async function runForItems(type, buildPayload, label) {
  working.value = true
  let ok = 0
  let queued = 0
  const errors = []
  for (const r of knownItems.value) {
    const out = await submitOp(type, buildPayload(r), label(r))
    if (out.status === 'error') errors.push(`${r.match.code}: ${out.error}`)
    else if (out.status === 'queued') queued++
    else ok++
  }
  working.value = false
  toast(`${ok} done${queued ? `, ${queued} queued` : ''}${errors.length ? `, ${errors.length} failed` : ''}`, errors.length ? 'warn' : 'ok')
  if (errors.length) console.warn(errors)
  refreshUnknown()
}

async function onPick(loc) {
  const mode = picking.value
  picking.value = null
  if (!loc) return
  if (mode === 'move') {
    await runForItems('move', (r) => ({ target: { type: 'item', id: r.match.id }, location: { id: loc.id } }), (r) => `Move ${r.match.code} → ${loc.name}`)
    for (const r of knownItems.value) r.match.location = loc.path || loc.name
  } else if (mode === 'audit') {
    const codes = rows.value.flatMap((r) => Array(Math.max(1, r.count)).fill(r.match?.code || r.raw))
    const out = await submitOp('audit', { location: { id: loc.id }, codes, recursive: true }, `Audit ${loc.name}`)
    if (out.status === 'error') return toast(out.error, 'err')
    if (out.status === 'queued') return toast('Audit queued - result appears in the location history when online', 'warn')
    auditResult.value = out.result
  }
}

async function setStatusAll(id) {
  statusFor.value = false
  const s = find.status(Number(id))
  await runForItems('transition', (r) => ({ target: { type: 'item', id: r.match.id }, status_id: s.id }), (r) => `${r.match.code}: ${s.name}`)
  for (const r of knownItems.value) r.match.status_id = s.id
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Free mode</h1>
      <button class="btn" type="button" @click="camera = !camera"><Icon :name="camera ? 'close' : 'camera'" size="sm" /> Camera</button>
      <button class="btn" type="button" :disabled="!rows.length" @click="exportCsv"><Icon name="download" size="sm" /> CSV</button>
      <button class="btn danger" type="button" :disabled="!rows.length" @click="clearAll"><Icon name="delete" size="sm" /> Clear</button>
    </div>
    <CameraScanner v-if="camera" class="mb" @close="camera = false" />
    <div class="field">
      <ScanField v-model="manual" placeholder="Scan or type codes - each scan counts" :camera="false" @scan="(v, src) => { add(v, src); manual = '' }" @enter="$event.trim() && add($event.trim(), 'manual'); manual = ''" />
    </div>

    <div class="row wrap mb">
      <div class="pill-toggle">
        <button type="button" :class="{ on: filter === 'all' }" @click="filter = 'all'">All {{ totals.codes }}</button>
        <button type="button" :class="{ on: filter === 'known' }" @click="filter = 'known'">Known {{ totals.known }}</button>
        <button type="button" :class="{ on: filter === 'new' }" @click="filter = 'new'">New {{ totals.unknown }}</button>
      </div>
      <span class="muted small">{{ totals.scans }} scans</span>
      <span class="spacer"></span>
      <template v-if="can.edit() && knownItems.length">
        <button class="btn small" type="button" :disabled="working" @click="picking = 'move'"><Icon name="swap-horizontal" size="sm" /> Move all</button>
        <button class="btn small" type="button" :disabled="working" @click="statusFor = true"><Icon name="check-circle" size="sm" /> Status</button>
        <button class="btn small" type="button" @click="printTargets = knownItems.map((r) => ({ type: 'item', id: r.match.id }))"><Icon name="printer" size="sm" /> Labels</button>
        <button class="btn small" type="button" :disabled="working" @click="picking = 'audit'"><Icon name="clipboard-check" size="sm" /> Audit…</button>
      </template>
    </div>

    <div class="card flush">
      <div v-for="r in shown" :key="r.key" class="result-row">
        <div class="col" style="gap: 2px; align-items: center">
          <button class="btn ghost icon-only small" type="button" title="+1" @click="bump(r, 1)"><Icon name="plus" size="sm" /></button>
          <span class="counter-badge">{{ r.count }}</span>
          <button class="btn ghost icon-only small" type="button" title="-1" @click="bump(r, -1)"><Icon name="minus" size="sm" /></button>
        </div>
        <div class="grow" style="min-width: 0">
          <div class="row wrap" style="gap: 0.4rem">
            <span v-if="r.pending" class="chip"><Icon name="refresh" size="sm" class="spin" /></span>
            <span v-else-if="!r.match" class="chip err">NEW</span>
            <RouterLink v-if="r.match?.entity_type === 'item'" :to="`/items/${r.match.id}`" class="strong truncate">{{ r.match.name }}</RouterLink>
            <RouterLink v-else-if="r.match?.entity_type === 'location'" :to="`/locations/${r.match.id}`" class="strong truncate"><Icon name="map-marker" size="sm" /> {{ r.match.name }}</RouterLink>
            <span v-else-if="r.match" class="strong">{{ r.match.name }} <span class="chip tiny">product</span></span>
            <span class="mono small">{{ r.raw }}</span>
          </div>
          <div class="row wrap small muted" style="gap: 0.4rem; margin-top: 2px">
            <span v-if="r.match?.type_id && r.match.entity_type === 'item'">{{ find.type(r.match.type_id)?.name }}</span>
            <span v-if="r.match?.category_id">· {{ categoryPath(r.match.category_id) }}</span>
            <StatusChip v-if="r.match?.status_id" :status-id="r.match.status_id" />
            <span v-if="r.match?.location"><Icon name="map-marker" size="sm" /> {{ r.match.location }}</span>
            <span v-if="r.match?.more">+{{ r.match.more }} more matches</span>
            <span v-if="r.offline" class="chip warn tiny">offline</span>
            <span :title="fmtDate(r.lastAt)">· {{ fmtDate(r.lastAt) }}</span>
          </div>
          <TrackingChip v-for="t in r.tracking.slice(0, 1)" :key="t.tracking_number" :t="t" :show-number="false" style="margin-top: 4px" />
        </div>
        <RouterLink v-if="!r.match && !r.pending && can.edit()" class="btn small" :to="{ path: '/items/new', query: { identifier: r.raw } }"><Icon name="plus" size="sm" /> Item</RouterLink>
      </div>
      <div v-if="!shown.length" class="empty"><Icon name="counter" class="icon" /><p>Scan codes to start counting.</p></div>
    </div>

    <LocationPicker v-if="picking" :title="picking === 'move' ? 'Move all known items to…' : 'Audit which location?'" @pick="onPick" @close="picking = null" />
    <Modal v-if="statusFor" title="Set status for all known items" @close="statusFor = false">
      <div class="list">
        <button v-for="s in store.statuses" :key="s.id" class="list-item clickable" type="button" style="border: 0; background: none; text-align: left" @click="setStatusAll(s.id)">
          <StatusChip :status="s" />
        </button>
      </div>
    </Modal>
    <PrintDialog v-if="printTargets" :targets="printTargets" @close="printTargets = null" />
    <Modal v-if="auditResult" title="Audit result" wide @close="auditResult = null">
      <p class="strong">{{ auditResult.summary }}</p>
      <h3 v-if="auditResult.missing.length">Missing</h3>
      <div class="list"><RouterLink v-for="i in auditResult.missing" :key="i.id" class="list-item" :to="`/items/${i.id}`">{{ i.name }} <span class="code-tag">{{ i.code }}</span></RouterLink></div>
      <h3 v-if="auditResult.unexpected.length" class="mt">Not expected here</h3>
      <div class="list"><RouterLink v-for="i in auditResult.unexpected" :key="i.id" class="list-item" :to="`/items/${i.id}`">{{ i.name }} <span class="muted small">{{ i.location?.path }}</span></RouterLink></div>
    </Modal>
  </div>
</template>
