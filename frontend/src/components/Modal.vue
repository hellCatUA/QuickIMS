<script setup>
import { onBeforeUnmount, onMounted } from 'vue'
import Icon from './Icon.vue'
import { modalClosed, modalOpened } from '@/lib/ui'

defineProps({ title: { type: String, default: '' }, wide: { type: Boolean, default: false } })
const emit = defineEmits(['close'])
const onKey = (e) => {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  modalOpened()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  modalClosed()
})
</script>

<template>
  <Teleport to="body">
    <div class="modal-backdrop" @mousedown.self="emit('close')">
      <div class="modal" :class="{ wide }" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>{{ title }}</h2>
          <button class="btn ghost icon-only" type="button" title="Close" @click="emit('close')"><Icon name="close" /></button>
        </div>
        <slot />
        <div v-if="$slots.footer" class="modal-foot"><slot name="footer" /></div>
      </div>
    </div>
  </Teleport>
</template>
