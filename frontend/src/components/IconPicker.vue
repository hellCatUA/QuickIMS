<script setup>
import { ref } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { PICKER_ICONS } from '@/lib/icons'

const model = defineModel({ type: String, default: '' })
defineProps({ color: { type: String, default: '' } })
const open = ref(false)
const q = ref('')
</script>

<template>
  <div class="row">
    <button class="btn" type="button" @click="open = true">
      <span class="type-icon" :style="color ? { background: color + '22', color } : null"><Icon :name="model || 'cube-outline'" size="sm" /></span>
      {{ model || 'Choose icon' }}
    </button>
    <Modal v-if="open" title="Choose icon" @close="open = false">
      <input v-model="q" placeholder="Filter…" class="mb" />
      <div class="tiles" style="grid-template-columns: repeat(auto-fill, minmax(64px, 1fr))">
        <button
          v-for="name in PICKER_ICONS.filter((n) => n.includes(q.trim().toLowerCase()))"
          :key="name"
          class="tile"
          type="button"
          style="min-height: 64px; align-items: center; justify-content: center"
          :title="name"
          @click="model = name; open = false"
        >
          <Icon :name="name" />
        </button>
      </div>
    </Modal>
  </div>
</template>
