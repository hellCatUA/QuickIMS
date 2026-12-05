<script setup>
// Audit a shelf or box: choose it, scan everything you find there, then see what is missing,
// what does not belong there and which codes are unknown. Works offline (result arrives when
// the queue is sent).
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import ScanField from '@/components/ScanField.vue'
import StatusChip from '@/components/StatusChip.vue'
import { get } from '@/lib/api'
import { normalizeCode } from '@/lib/codes'
import { lookupCode } from '@/lib/lookup'
import { itemsInSubtree } from '@/lib/offline/codeindex'
import { submitOp } from '@/lib/offline/queue'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { find, store } from '@/lib/store'
import { feedback, toast } from '@/lib/ui'

const props = defineProps({ wf: { type: Object, required: true } })
const route = useRoute()
const o = computed(() => props.wf.options)
const loc = ref(null)
const pickLoc = ref(false)
const expected = ref([]) // [{id, code, name, location?, status?}]
const found = ref(new Map()) // id -> count
const unexpected = ref([])
const unknown = ref([])
const codes = ref([])
const manual = ref('')
const moveUnexpected = ref(o.value.move_unexpected === 'always')
const missingStatus = ref(o.value.missing_status_id || '')
const result = ref(null)
const busy = ref(false)
const offlineExpected = ref(false)

async function chooseLocation(l) {
  loc.value = l
  pickLoc.value = false
  found.value = new Map()
  unexpected.value = []
  unknown.value = []
  codes.value = []
  result.value = null
  try {
    const res = await get('/api/items', { location_id: l.id, recursive: o.value.recursive, per_page: 500 })
    expected.value = res.items
    offlineExpected.value = false
  } catch {
    expected.value = itemsInSubtree(l.id).map((i) => ({ id: i.id, code: i.code, name: i.name, type_id: i.type_id }))
    offlineExpected.value = true
  }
}

// The session of a scanned location (design F5): what was found, not expected and unknown here, until another location
// is chosen. A repeat is counted as before (×n); its sound is "Already scanned" - except for items counted by quantity
// while "Count quantities" is on, where scanning again is how they are counted.
const byQuantity = (it) => (it?.tracking || find.type(it?.type?.id ?? it?.type_id)?.tracking) === 'bulk'
const countsQuantity = (it) => !!o.value.count_quantities && byQuantity(it)
function repeated(source, it, before) {
  if (countsQuantity(it)) feedback[before]()
  else doubleScan('audit', source, before)
}

onMounted(async () => {
  if (route.query.location_id) {
    try {
      const l = await get(`/api/locations/${route.query.location_id}`)
      chooseLocation({ id: l.id, name: l.name, path: l.full_path })
    } catch {
      /* ignore */
    }
  }
})

const expectedById = computed(() => new Map(expected.value.map((i) => [i.id, i])))
const missing = computed(() => expected.value.filter((i) => !found.value.has(i.id)))

async function onScanned({ value, source = 'manual' }) {
  if (!loc.value) {
    const res = await lookupCode(value).catch(() => null)
    const l = res?.matches.find((m) => m.entity_type === 'location')
    if (l) return chooseLocation({ id: l.id, name: l.location.name, path: l.location.full_path })
    return feedback.error()
  }
  codes.value.push(value)
  const code = normalizeCode(value)
  let hit = expected.value.find((i) => i.code === code)
  if (!hit) {
    const res = await lookupCode(value).catch(() => null)
    const m = res?.matches.find((x) => x.entity_type === 'item')
    if (m && expectedById.value.has(m.id)) hit = expectedById.value.get(m.id)
    else if (m) {
      // not expected here: listed once
      if (unexpected.value.some((u) => u.id === m.id)) return repeated(source, m.item, 'warn')
      unexpected.value.unshift(m.item)
      return feedback.warn()
    } else if (res?.matches.some((x) => x.entity_type === 'location')) {
      return feedback.read(source)
    } else {
      // unknown: listed once
      if (unknown.value.some((u) => normalizeCode(u) === code)) return repeated(source, null, 'error')
      unknown.value.unshift(value)
      return feedback.error()
    }
  }
  const m = new Map(found.value)
  const n = (m.get(hit.id) || 0) + 1
  m.set(hit.id, n)
  found.value = m
  if (n > 1) repeated(source, hit, 'ok')
  else feedback.ok()
}
let off = null
onMounted(() => (off = onScan(onScanned, { allowRepeat: true })))
onBeforeUnmount(() => off?.())

async function finish() {
  busy.value = true
  const out = await submitOp('audit', {
    workflow_id: props.wf.id, location: { id: loc.value.id }, codes: codes.value, recursive: o.value.recursive,
    move_unexpected: moveUnexpected.value, missing_status_id: missingStatus.value || null, count_quantities: o.value.count_quantities,
  }, `Audit ${loc.value.name}`)
  busy.value = false
  if (out.status === 'error') return toast(out.error, 'err')
  if (out.status === 'queued') {
    toast('Audit saved on this device - it will be applied when online', 'warn')
    result.value = { summary: `Queued: ${found.value.size} found, ${missing.value.length} missing, ${unexpected.value.length} unexpected` }
    return
  }
  result.value = out.result
  feedback.ok()
}
// v: the field's text; source: where a scan came from ('keyboard', 'camera', 'serial'), none for Enter (typed)
function typed(v, source = 'manual') {
  if (v.trim()) onScanned({ value: v.trim(), source })
  manual.value = ''
}
</script>

<template>
  <div>
    <div class="card">
      <div class="field">
        <label>Location to audit</label>
        <button class="btn large" type="button" style="justify-content: flex-start" @click="pickLoc = true">
          <Icon name="map-marker" /> {{ loc ? loc.path || loc.name : 'Scan the shelf / box label or choose…' }}
        </button>
        <span v-if="offlineExpected" class="help">Offline: expected items come from this device's copy.</span>
      </div>
      <template v-if="loc && !result">
        <div class="field mb0"><ScanField v-model="manual" placeholder="Scan everything you find here" @scan="typed" @enter="typed" /></div>
        <div class="row wrap mt">
          <span class="chip ok">{{ found.size }} / {{ expected.length }} found</span>
          <span class="chip err">{{ missing.length }} missing</span>
          <span class="chip warn">{{ unexpected.length }} not expected</span>
          <span v-if="unknown.length" class="chip">{{ unknown.length }} unknown</span>
        </div>
      </template>
    </div>

    <template v-if="loc && !result">
      <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); align-items: start">
        <div class="card flush">
          <div style="padding: 0.6rem 0.75rem" class="strong">Expected here</div>
          <div v-for="i in expected" :key="i.id" class="result-row">
            <span class="state" :class="found.has(i.id) ? 'ok' : 'wait'"><Icon :name="found.has(i.id) ? 'check' : 'help-circle'" size="sm" /></span>
            <span class="grow truncate">{{ i.name }} <span class="code-tag">{{ i.code }}</span></span>
            <span v-if="found.get(i.id) > 1" class="chip tiny">×{{ found.get(i.id) }}</span>
          </div>
          <div v-if="!expected.length" class="empty small">Nothing expected here.</div>
        </div>
        <div>
          <div v-if="unexpected.length" class="card flush">
            <div style="padding: 0.6rem 0.75rem" class="strong">Not expected here</div>
            <div v-for="i in unexpected" :key="i.id" class="result-row">
              <span class="state wait"><Icon name="alert" size="sm" /></span>
              <span class="grow truncate">{{ i.name }} <span class="muted small">{{ i.location?.path || i.location?.name || 'no location' }}</span></span>
            </div>
          </div>
          <div v-if="unknown.length" class="card flush">
            <div style="padding: 0.6rem 0.75rem" class="strong">Unknown codes</div>
            <div v-for="c in unknown" :key="c" class="result-row"><span class="state err"><Icon name="close" size="sm" /></span><span class="mono grow">{{ c }}</span></div>
          </div>
        </div>
      </div>
      <div class="card">
        <label v-if="o.move_unexpected !== 'never'" class="check mb"><input v-model="moveUnexpected" type="checkbox" /> Move the "not expected" items to {{ loc.name }}</label>
        <div class="field">
          <label>Mark missing items as</label>
          <select v-model="missingStatus"><option value="">Leave them as they are</option><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <button class="btn primary large block" type="button" :disabled="busy || !codes.length" @click="finish"><Icon name="clipboard-check" /> Finish audit</button>
      </div>
    </template>

    <div v-if="result" class="card">
      <h2>{{ result.summary }}</h2>
      <template v-if="result.missing">
        <h3 v-if="result.missing.length">Missing</h3>
        <div class="list"><RouterLink v-for="i in result.missing" :key="i.id" class="list-item" :to="`/items/${i.id}`"><span class="grow">{{ i.name }} <span class="code-tag">{{ i.code }}</span></span><StatusChip :status="i.status" /></RouterLink></div>
        <p v-if="result.moved" class="mt">{{ result.moved }} items were moved here.</p>
      </template>
      <button class="btn mt" type="button" @click="chooseLocation(loc)">Audit again</button>
    </div>

    <LocationPicker v-if="pickLoc" @pick="chooseLocation" @close="pickLoc = false" />
  </div>
</template>
