<script setup>
// Temporary values QuickIMS has not been able to put back yet (hw.restores: the scanner did not confirm the
// restore). They are sent again by themselves; "Try again now" sends them at once. Unplugging the scanner ends
// every temporary value as well (they last until power-off).
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { hw, retryRestores } from '@/lib/scanner/honeywell'
import { toast } from '@/lib/ui'

const props = defineProps({
  keys: { type: Array, default: null }, // only restores of these settings (null = all)
})

const items = computed(() => {
  const sn = hw.identity?.serialNumber || ''
  const byWhat = new Map() // one line per test (the error-sound test can have two settings)
  for (const [k, e] of Object.entries(hw.restores)) {
    if (props.keys && !props.keys.includes(k)) continue
    if (sn && e.serialNumber && e.serialNumber !== sn) continue
    if (!byWhat.has(e.what)) byWhat.set(e.what, e)
  }
  return [...byWhat.values()]
})
const working = ref(false)
async function retry() {
  working.value = true
  try {
    const r = await retryRestores()
    if (r.status !== 'ack') toast(`The scanner did not answer (${r.status}). Unplug it and plug it in again to end the temporary values.`, 'warn')
  } finally {
    working.value = false
  }
}
</script>

<template>
  <div v-if="items.length" class="notice warn" role="status" data-testid="scanner-restore-notice">
    <Icon name="alert-outline" size="sm" />
    <div class="grow" style="min-width: 0">
      <div v-for="e in items" :key="e.what" class="strong">{{ e.problem }}</div>
      <div class="small" style="margin-top: 0.2rem">
        QuickIMS tries again by itself, also when the scanner is connected again. Unplugging the scanner and plugging it
        in again ends it as well: temporary values last until power-off.
      </div>
      <button class="btn small" type="button" style="margin-top: 0.4rem" data-testid="scanner-restore-retry" :disabled="working || hw.status !== 'ready'" @click="retry">
        <Icon name="refresh" size="sm" :class="{ spin: working }" /> Try again now
      </button>
    </div>
  </div>
</template>
