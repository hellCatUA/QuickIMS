<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import CameraScanner from '@/components/CameraScanner.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import Modal from '@/components/Modal.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import ScanResult from '@/components/ScanResult.vue'
import { post } from '@/lib/api'
import { normalizeCode } from '@/lib/codes'
import { lookupCode, resolveOne } from '@/lib/lookup'
import { submitOp } from '@/lib/offline/queue'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { can, store } from '@/lib/store'
import { readLocal, writeLocal } from '@/lib/storage'
import { feedback, toast, toastError } from '@/lib/ui'

const route = useRoute()
const router = useRouter()
const manual = ref('')
const camera = ref(readLocal('qims.scan.camera') === '1')
const results = ref([])
const busy = ref(false)
const resultBox = ref(null)

const attachFor = ref(null) // code to attach to an existing item
const attachInput = ref('')
const newLocationFor = ref(null)
const newLoc = ref({ name: '', location_type_id: null, parent: null })
const pickParent = ref(false)
const moveItem = ref(null)
const printTargets = ref(null)

watch(camera, (v) => writeLocal('qims.scan.camera', v ? '1' : '0'))

// The results on this page are its scanning session (design F5): a code scanned again (the same normalized text) moves
// its result to the top, marked "Scanned again", and is looked up afresh. Its sound is "Already scanned" only when This
// device → Feedback → "Play it in: Scan page" is ticked (off by default); else the result's sound, as before.
const outcome = (res) => (res.matches.length ? 'ok' : res.tracking.length || res.reserved_code ? 'warn' : 'error')
async function handle(value, source = '') {
  const norm = normalizeCode(value)
  const prev = results.value.find((r) => r.norm === norm)
  if (prev) {
    prev.again = (prev.again || 1) + 1
    results.value = [prev, ...results.value.filter((r) => r !== prev)]
  }
  busy.value = !prev
  try {
    const res = await lookupCode(value)
    if (prev) {
      prev.res = res
      doubleScan('scan', source, outcome(res))
    } else {
      results.value.unshift({ key: Date.now() + Math.random(), norm, res, again: 0 })
      if (results.value.length > 20) results.value.pop()
      feedback[outcome(res)]()
    }
    feedback.flash(resultBox.value, !!res.matches.length)
  } catch (e) {
    feedback.error()
    toastError(e)
  } finally {
    busy.value = false
  }
}

let off = null
onMounted(() => {
  off = onScan(({ value, source }) => handle(value, source))
  if (route.query.code) handle(String(route.query.code))
})
onBeforeUnmount(() => off?.())
watch(
  () => route.query.code,
  (c) => {
    if (c && !results.value.some((r) => r.res.query === c)) handle(String(c))
  },
)

function submitManual(v, source = 'manual') {
  if (v.trim()) handle(v.trim(), source)
  manual.value = ''
}

function createItem(res) {
  router.push({ path: '/items/new', query: res.reserved_code ? { code: res.internal_candidate } : { identifier: res.text } })
}

async function attach() {
  const target = attachInput.value.trim()
  if (!target) return
  const { hit, error } = await resolveOne(target, ['item'])
  if (!hit) return toast(error || `No item found for ${target}`, 'err')
  const out = await submitOp('identify', { target: { type: 'item', id: hit.id }, kind: 'other', value: attachFor.value }, `Attach ${attachFor.value}`)
  if (out.status === 'error') return toast(out.error, 'err')
  toast(out.status === 'queued' ? 'Queued - will be attached when online' : `Code added to ${hit.item.name}`, 'ok')
  attachFor.value = null
  attachInput.value = ''
}

async function createLocation() {
  try {
    const loc = await post('/api/locations', {
      name: newLoc.value.name, location_type_id: newLoc.value.location_type_id, parent_id: newLoc.value.parent?.id ?? null,
      code: newLocationFor.value,
    })
    newLocationFor.value = null
    router.push(`/locations/${loc.id}`)
  } catch (e) {
    toastError(e)
  }
}

async function moveTo(loc) {
  const item = moveItem.value
  moveItem.value = null
  if (!loc) return
  const out = await submitOp('move', { target: { type: 'item', id: item.id }, location: { id: loc.id } }, `Move ${item.code} → ${loc.name}`)
  if (out.status === 'error') return toast(out.error, 'err')
  toast(out.status === 'queued' ? 'Move queued (offline)' : `Moved to ${loc.path || loc.name}`, 'ok')
}

async function setStatus(item, statusId) {
  const s = store.statuses.find((x) => x.id === Number(statusId))
  const out = await submitOp('transition', { target: { type: 'item', id: item.id }, status_id: Number(statusId) }, `${item.code}: ${s?.name}`)
  if (out.status === 'error') return toast(out.error, 'err')
  toast(out.status === 'queued' ? 'Status change queued (offline)' : `${item.name}: ${s?.name}`, 'ok')
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head">
      <h1>Scan</h1>
      <button class="btn" :class="{ primary: !camera }" type="button" @click="camera = !camera">
        <Icon :name="camera ? 'close' : 'camera'" size="sm" /> {{ camera ? 'Hide camera' : 'Camera' }}
      </button>
    </div>
    <CameraScanner v-if="camera" class="mb" @close="camera = false" />
    <div class="field">
      <ScanField v-model="manual" placeholder="Scan with the scanner, or type a code and press Enter" :camera="false" @enter="submitManual" @scan="submitManual" />
      <span class="help">Keyboard-mode scanners work anywhere on this page. Codes are looked up {{ store.fromCache ? 'on this device (offline)' : 'on the server' }}.</span>
    </div>

    <div ref="resultBox">
      <div v-if="busy" class="skeleton mb" style="height: 3rem"></div>
      <div v-for="(r, idx) in results" :key="r.key" :style="idx ? 'opacity: 0.75' : ''">
        <div v-if="r.again" class="scanned-again"><span class="chip info" data-testid="scan-again">Scanned again</span></div>
        <ScanResult :result="r.res" @create-item="createItem(r.res)" @attach="attachFor = r.res.text" @create-location="newLocationFor = r.res.internal_candidate; newLoc = { name: '', location_type_id: store.locationTypes[0]?.id, parent: null }" />
        <div v-if="idx === 0 && r.res.matches.length === 1 && r.res.matches[0].entity_type === 'item' && can.edit()" class="btn-row" style="margin: -0.5rem 0 1rem">
          <button class="btn small" type="button" @click="moveItem = r.res.matches[0].item"><Icon name="swap-horizontal" size="sm" /> Move</button>
          <select class="btn small" style="width: auto; min-height: 30px" @change="setStatus(r.res.matches[0].item, $event.target.value); $event.target.value = ''">
            <option value="">Set status…</option>
            <option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
          <button class="btn small" type="button" @click="printTargets = [{ type: 'item', id: r.res.matches[0].id }]"><Icon name="printer" size="sm" /> Label</button>
        </div>
      </div>
      <div v-if="!results.length && !busy" class="empty">
        <Icon name="barcode-scan" class="icon" />
        <p>Scan a QuickIMS label, a manufacturer barcode, a serial number or a parcel tracking number.</p>
      </div>
    </div>

    <Modal v-if="attachFor" title="Add code to an existing item" @close="attachFor = null">
      <p class="small">Code <span class="code-tag">{{ attachFor }}</span> will be added to the item you scan or type below.</p>
      <ScanField v-model="attachInput" placeholder="Scan the item's QuickIMS label" autofocus @scan="attach" @enter="attach" />
      <template #footer><button class="btn primary" type="button" @click="attach">Add</button></template>
    </Modal>

    <Modal v-if="newLocationFor" title="New location with this label" @close="newLocationFor = null">
      <p class="small">Label code <span class="code-tag">{{ newLocationFor }}</span></p>
      <div class="field"><label>Name</label><input v-model="newLoc.name" autofocus /></div>
      <div class="field"><label>Type</label>
        <select v-model="newLoc.location_type_id"><option v-for="t in store.locationTypes" :key="t.id" :value="t.id">{{ t.name }}</option></select>
      </div>
      <div class="field"><label>Inside</label>
        <button class="btn" type="button" @click="pickParent = true">{{ newLoc.parent?.path || 'Top level' }}</button>
      </div>
      <template #footer><button class="btn primary" type="button" :disabled="!newLoc.name" @click="createLocation">Create</button></template>
    </Modal>
    <LocationPicker v-if="pickParent" allow-none @pick="newLoc.parent = $event; pickParent = false" @close="pickParent = false" />
    <LocationPicker v-if="moveItem" :title="`Move ${moveItem.name} to…`" @pick="moveTo" @close="moveItem = null" />
    <PrintDialog v-if="printTargets" :targets="printTargets" @close="printTargets = null" />
  </div>
</template>

<style scoped>
.scanned-again { margin: 0 0 0.35rem; }
</style>
