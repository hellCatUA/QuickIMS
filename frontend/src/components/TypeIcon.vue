<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import { find } from '@/lib/store'

const props = defineProps({
  typeId: { type: Number, default: null },
  locationTypeId: { type: Number, default: null },
  icon: { type: String, default: '' },
  color: { type: String, default: '' },
})
const meta = computed(() => {
  if (props.icon) return { icon: props.icon, color: props.color }
  if (props.locationTypeId) return find.locationType(props.locationTypeId) || { icon: 'map-marker' }
  return find.type(props.typeId) || { icon: 'cube-outline' }
})
</script>

<template>
  <span class="type-icon" :style="meta.color ? { background: meta.color + '22', color: meta.color } : null">
    <Icon :name="meta.icon || (locationTypeId ? 'map-marker' : 'cube-outline')" size="sm" />
  </span>
</template>
