<script setup>
import Icon from './Icon.vue'
import { CARRIER_LABEL } from '@/lib/tracking'

defineProps({ t: { type: Object, required: true }, showNumber: { type: Boolean, default: true } })
</script>

<template>
  <span class="row wrap" style="gap: 0.4rem">
    <span class="chip info" :title="t.format_name + (t.service ? ' · ' + t.service : '')">
      <Icon name="truck-delivery" size="sm" />{{ CARRIER_LABEL[t.carrier] || t.carrier_name }}
      <span v-if="t.strength === 'weak'" class="tiny" title="No check digit - could also be another kind of number">?</span>
    </span>
    <span v-if="showNumber" class="mono small">{{ t.tracking_number }}</span>
    <a v-if="t.url" class="btn small" :href="t.url" target="_blank" rel="noopener noreferrer">
      <Icon name="open-in-new" size="sm" /> Track
    </a>
  </span>
</template>
