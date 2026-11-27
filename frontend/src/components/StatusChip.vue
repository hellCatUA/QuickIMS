<script setup>
import { computed } from 'vue'
import { find } from '@/lib/store'

const props = defineProps({ status: { type: Object, default: null }, statusId: { type: Number, default: null } })
const s = computed(() => {
  const id = props.status?.id ?? props.statusId
  return find.status(id) || props.status
})
</script>

<template>
  <span v-if="s" class="chip" :title="s.description || s.name">
    <span class="dot" :style="{ background: s.color || '#64748b' }"></span>{{ s.name }}
  </span>
  <span v-else class="chip muted">No status</span>
</template>
