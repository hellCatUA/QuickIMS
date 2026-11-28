<script setup>
import { computed, ref } from 'vue'
import CameraScanner from '@/components/CameraScanner.vue'
import Icon from '@/components/Icon.vue'
import { find, store } from '@/lib/store'
import { readLocal, writeLocal } from '@/lib/storage'
import AdjustRunner from './workflows/AdjustRunner.vue'
import AuditRunner from './workflows/AuditRunner.vue'
import MoveRunner from './workflows/MoveRunner.vue'
import ReceiveRunner from './workflows/ReceiveRunner.vue'
import TransitionRunner from './workflows/TransitionRunner.vue'

const props = defineProps({ id: { type: Number, required: true } })
const wf = computed(() => find.workflow(props.id))
const runner = computed(() => ({ receive: ReceiveRunner, transition: TransitionRunner, move: MoveRunner, audit: AuditRunner, adjust: AdjustRunner })[wf.value?.kind])
const camera = ref(readLocal('qims.wf.camera') === '1')
function toggleCamera() {
  camera.value = !camera.value
  writeLocal('qims.wf.camera', camera.value ? '1' : '0')
}
</script>

<template>
  <div class="page narrow">
    <template v-if="wf">
      <div class="page-head">
        <span class="tile-icon" style="width: 40px; height: 40px; border-radius: 10px; display: grid; place-items: center; color: #fff" :style="{ background: wf.color || 'var(--accent)' }"><Icon :name="wf.icon || 'play'" /></span>
        <div style="flex: 1">
          <h1 class="mb0">{{ wf.name }}</h1>
          <div class="small muted">{{ wf.description }}</div>
        </div>
        <button class="btn" type="button" @click="toggleCamera"><Icon :name="camera ? 'close' : 'camera'" size="sm" /> Camera</button>
      </div>
      <div v-if="store.fromCache" class="notice warn small"><Icon name="cloud-off-outline" size="sm" /> Offline: everything you do is stored on this device and sent automatically later.</div>
      <CameraScanner v-if="camera" class="mb" compact @close="toggleCamera" />
      <component :is="runner" :key="wf.id" :wf="wf" />
    </template>
    <div v-else class="empty">Workflow not found.</div>
  </div>
</template>
