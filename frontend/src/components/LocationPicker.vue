<script setup>
// Pick a location: scan its QR label, search by name/code, or browse the tree.
import { computed, onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import ScanField from './ScanField.vue'
import TypeIcon from './TypeIcon.vue'
import LocationTreeNode from './LocationTreeNode.vue'
import { get } from '@/lib/api'
import { normalizeCode } from '@/lib/codes'
import { localLookup } from '@/lib/offline/codeindex'
import { toast } from '@/lib/ui'

const props = defineProps({
  title: { type: String, default: 'Choose location' },
  allowNone: { type: Boolean, default: false },
  excludeId: { type: Number, default: null },
})
const emit = defineEmits(['pick', 'close'])

const tree = ref([])
const q = ref('')
const open = ref(new Set())
const loading = ref(true)
const offline = ref(false)

onMounted(async () => {
  try {
    tree.value = await get('/api/locations/tree')
  } catch {
    offline.value = true
  } finally {
    loading.value = false
  }
})

const children = computed(() => {
  const map = new Map()
  for (const l of tree.value) {
    if (l.is_archived || l.id === props.excludeId) continue
    const k = l.parent_id || 0
    if (!map.has(k)) map.set(k, [])
    map.get(k).push(l)
  }
  return map
})
const byId = computed(() => new Map(tree.value.map((l) => [l.id, l])))
function pathOf(l) {
  const names = []
  let cur = l
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    names.unshift(cur.name)
    cur = byId.value.get(cur.parent_id)
  }
  return names.join(' / ')
}
const results = computed(() => {
  const term = q.value.trim().toLowerCase()
  if (!term) return []
  return tree.value
    .filter((l) => !l.is_archived && l.id !== props.excludeId && (l.name.toLowerCase().includes(term) || l.code.toLowerCase().includes(term)))
    .slice(0, 50)
})

function toggle(id) {
  const s = new Set(open.value)
  s.has(id) ? s.delete(id) : s.add(id)
  open.value = s
}
function pick(l) {
  emit('pick', l ? { id: l.id, name: l.name, code: l.code, path: pathOf(l), type_id: l.type_id } : null)
}
function onScan(value) {
  const code = normalizeCode(value)
  const hit = tree.value.find((l) => l.code === code)
  if (hit) return pick(hit)
  const local = localLookup(value).matches.find((m) => m.entity_type === 'location')
  if (local) return emit('pick', { id: local.id, name: local.location.name, code: local.location.code, path: local.location.full_path })
  toast(`${value} is not a location`, 'err')
}
</script>

<template>
  <Modal :title="title" @close="emit('close')">
    <ScanField v-model="q" placeholder="Scan the location's QR label or type to search" autofocus :replace-on-scan="true" @scan="onScan" />
    <p v-if="offline" class="notice warn small mt">Offline: scan a location label (uses the copy stored on this device).</p>
    <div class="list mt" style="max-height: 55vh; overflow-y: auto">
      <button v-if="allowNone" class="list-item clickable" type="button" style="border: 0; background: none; text-align: left" @click="pick(null)">
        <Icon name="close-circle" /> <span class="grow">No location</span>
      </button>
      <template v-if="q.trim()">
        <button v-for="l in results" :key="l.id" class="list-item clickable" type="button" style="border: 0; background: none; text-align: left; width: 100%" @click="pick(l)">
          <TypeIcon :location-type-id="l.type_id" />
          <span class="grow"><span class="title">{{ l.name }}</span><span class="sub">{{ pathOf(l) }} · {{ l.code }}</span></span>
        </button>
        <div v-if="!results.length" class="empty small">No match</div>
      </template>
      <div v-else class="tree">
        <div v-if="loading" class="skeleton" style="height: 2rem"></div>
        <ul>
          <LocationTreeNode
            v-for="l in children.get(0) || []"
            :key="l.id"
            :node="l"
            :children-map="children"
            :open="open"
            @toggle="toggle"
            @pick="pick"
          />
        </ul>
        <div v-if="!loading && !(children.get(0) || []).length" class="empty small">No locations yet.</div>
      </div>
    </div>
  </Modal>
</template>
