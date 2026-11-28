<script setup>
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import { can, store } from '@/lib/store'

const router = useRouter()
const workflows = computed(() => store.workflows.filter((w) => w.is_active))
const KIND = { receive: 'Receive', transition: 'Change status', move: 'Move', audit: 'Audit', adjust: 'Quantity' }
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Workflows</h1>
      <RouterLink v-if="can.admin()" class="btn" to="/settings/workflows"><Icon name="cog" size="sm" /> Edit workflows</RouterLink>
    </div>
    <p v-if="!can.edit()" class="notice info small">Your role can view items but not run workflows.</p>
    <div class="tiles">
      <button v-for="w in workflows" :key="w.id" class="tile" type="button" :disabled="!can.edit()" @click="router.push(`/workflows/${w.id}`)">
        <span class="tile-icon" :style="{ background: w.color || 'var(--accent)' }"><Icon :name="w.icon || 'play'" /></span>
        <span class="tile-title">{{ w.name }}</span>
        <span class="tile-sub">{{ w.description || KIND[w.kind] }}</span>
      </button>
    </div>
  </div>
</template>
