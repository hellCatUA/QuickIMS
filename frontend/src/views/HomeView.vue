<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import HistoryList from '@/components/HistoryList.vue'
import { get } from '@/lib/api'
import { can, store } from '@/lib/store'

const router = useRouter()
const stats = ref(null)
const workflows = computed(() => store.workflows.filter((w) => w.is_active))

onMounted(async () => {
  stats.value = await get('/api/stats').catch(() => null)
})
function statusCount(id) {
  return stats.value?.by_status.find((s) => s.status_id === id)?.count || 0
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Hello, {{ store.me?.display_name }}</h1>
      <RouterLink class="btn" to="/scan"><Icon name="barcode-scan" size="sm" /> Scan</RouterLink>
      <RouterLink v-if="can.edit()" class="btn primary" to="/items/new"><Icon name="plus" size="sm" /> New item</RouterLink>
    </div>

    <div v-if="stats" class="tiles mb">
      <RouterLink v-for="s in store.statuses" :key="s.id" class="tile" :to="{ path: '/items', query: { status_id: s.id } }" style="min-height: 0">
        <span class="row"><span class="chip"><span class="dot" :style="{ background: s.color }"></span>{{ s.name }}</span></span>
        <span style="font-size: 1.6rem; font-weight: 800">{{ statusCount(s.id) }}</span>
      </RouterLink>
      <RouterLink class="tile" :to="{ path: '/items', query: { assigned: 'true' } }" style="min-height: 0">
        <span class="chip"><Icon name="account-arrow-right" size="sm" /> Handed out</span>
        <span style="font-size: 1.6rem; font-weight: 800">{{ stats.assigned }}</span>
      </RouterLink>
      <RouterLink v-if="stats.low_stock" class="tile" to="/items?low=1" style="min-height: 0">
        <span class="chip warn"><Icon name="alert" size="sm" /> Low stock</span>
        <span style="font-size: 1.6rem; font-weight: 800">{{ stats.low_stock }}</span>
      </RouterLink>
    </div>

    <h2>Workflows</h2>
    <div class="tiles mb">
      <button v-for="w in workflows" :key="w.id" class="tile" type="button" :disabled="!can.edit()" @click="router.push(`/workflows/${w.id}`)">
        <span class="tile-icon" :style="{ background: w.color || 'var(--accent)' }"><Icon :name="w.icon || 'play'" /></span>
        <span class="tile-title">{{ w.name }}</span>
        <span class="tile-sub">{{ w.description }}</span>
      </button>
      <RouterLink class="tile" to="/count">
        <span class="tile-icon" style="background: #334155"><Icon name="counter" /></span>
        <span class="tile-title">Free mode</span>
        <span class="tile-sub">Scan anything and count it. Export or act on the list.</span>
      </RouterLink>
    </div>

    <div class="card">
      <div class="card-head"><h2>Recent activity</h2><RouterLink to="/activity" class="small">All</RouterLink></div>
      <HistoryList :limit="12" />
    </div>
  </div>
</template>
