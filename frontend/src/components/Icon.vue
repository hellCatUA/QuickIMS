<script setup>
import { computed } from 'vue'
import { iconPath } from '@/lib/icons'

const props = defineProps({
  name: { type: String, default: '' },
  size: { type: String, default: '' },
  fallback: { type: String, default: 'cube-outline' },
  title: { type: String, default: '' },
})
const path = computed(() => iconPath(props.name, props.fallback))
</script>

<template>
  <svg class="icon" :class="size" viewBox="0 0 24 24" :aria-hidden="title ? undefined : 'true'" :role="title ? 'img' : undefined">
    <title v-if="title">{{ title }}</title>
    <path :d="path" />
  </svg>
</template>
