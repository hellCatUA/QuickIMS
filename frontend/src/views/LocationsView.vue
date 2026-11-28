<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import LocationEditModal from '@/components/LocationEditModal.vue'
import LocationTreeNode from '@/components/LocationTreeNode.vue'
import ScanField from '@/components/ScanField.vue'
import TypeIcon from '@/components/TypeIcon.vue'
import { get } from '@/lib/api'
import { can } from '@/lib/store'
import { readLocalJSON, writeLocalJSON } from '@/lib/storage'

const router = useRouter()
const tree = ref([])
const q = ref('')
const savedOpen = readLocalJSON('qims.tree.open', [])
const open = ref(new Set(Array.isArray(savedOpen) ? savedOpen : []))
const creating = ref(false)
const showArchived = ref(false)
const error = ref('')

async function load() {
  try {
    tree.value = await get('/api/locations/tree')
  } catch (e) {
    error.value = e.offline ? 'Offline - the location tree needs a connection.' : e.message
  }
}
onMounted(load)

const children = computed(() => {
  const map = new Map()
  for (const l of tree.value) {
    if (l.is_archived && !showArchived.value) continue
    const k = l.parent_id || 0
    if (!map.has(k)) map.set(k, [])
    map.get(k).push(l)
  }
  return map
})
const byId = computed(() => new Map(tree.value.map((l) => [l.id, l])))
const pathOf = (l) => {
  const names = []
  const seen = new Set()
  let cur = byId.value.get(l.parent_id)
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    names.unshift(cur.name)
    cur = byId.value.get(cur.parent_id)
  }
  return names.join(' / ')
}
const results = computed(() => {
  const t = q.value.trim().toLowerCase()
  if (!t) return []
  return tree.value.filter((l) => l.name.toLowerCase().includes(t) || l.code.toLowerCase().includes(t)).slice(0, 100)
})
function toggle(id) {
  const s = new Set(open.value)
  s.has(id) ? s.delete(id) : s.add(id)
  open.value = s
  writeLocalJSON('qims.tree.open', [...s])
}
function expandAll() {
  open.value = new Set(tree.value.map((l) => l.id))
}
function onScan(v) {
  const hit = tree.value.find((l) => l.code === v.trim().toUpperCase())
  if (hit) router.push(`/locations/${hit.id}`)
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Locations</h1>
      <button class="btn" type="button" @click="expandAll"><Icon name="sitemap" size="sm" /> Expand all</button>
      <button v-if="can.edit()" class="btn primary" type="button" @click="creating = true"><Icon name="plus" size="sm" /> New</button>
    </div>
    <div v-if="error" class="notice warn">{{ error }}</div>
    <div class="field"><ScanField v-model="q" placeholder="Search or scan a location label" clearable @scan="onScan" /></div>
    <label class="check small mb"><input v-model="showArchived" type="checkbox" /> Show archived</label>
    <div class="card">
      <div v-if="q.trim()" class="list">
        <RouterLink v-for="l in results" :key="l.id" class="list-item" :to="`/locations/${l.id}`">
          <TypeIcon :location-type-id="l.type_id" />
          <span class="grow"><span class="title">{{ l.name }}</span><span class="sub">{{ pathOf(l) || 'Top level' }} · {{ l.code }}</span></span>
        </RouterLink>
        <div v-if="!results.length" class="empty">No match</div>
      </div>
      <div v-else class="tree">
        <ul>
          <LocationTreeNode v-for="l in children.get(0) || []" :key="l.id" :node="l" :children-map="children" :open="open" @toggle="toggle" @pick="router.push(`/locations/${$event.id}`)" />
        </ul>
        <div v-if="!tree.length && !error" class="empty"><Icon name="map-marker" class="icon" /><p>No locations yet. Start with a site or a warehouse.</p></div>
      </div>
    </div>
    <LocationEditModal v-if="creating" @saved="(l) => { creating = false; router.push(`/locations/${l.id}`) }" @close="creating = false" />
  </div>
</template>
