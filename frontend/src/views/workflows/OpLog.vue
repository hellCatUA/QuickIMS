<script setup>
import Icon from '@/components/Icon.vue'
import StatusChip from '@/components/StatusChip.vue'

defineProps({ rows: { type: Array, required: true }, stateOf: { type: Function, required: true }, counts: { type: Object, required: true } })
const emit = defineEmits(['print'])
</script>

<template>
  <div v-if="rows.length" class="card flush">
    <div class="row small" style="padding: 0.6rem 0.75rem; border-bottom: 1px solid var(--border)">
      <span class="chip ok">{{ counts.applied }} done</span>
      <span v-if="counts.queued" class="chip warn">{{ counts.queued }} queued</span>
      <span v-if="counts.error" class="chip err">{{ counts.error }} failed</span>
    </div>
    <div v-for="r in rows" :key="r.key" class="result-row">
      <template v-for="s in [stateOf(r)]" :key="s.status">
        <span class="state" :class="{ ok: s.status === 'applied', err: s.status === 'error', wait: s.status === 'queued' || s.status === 'sending' }">
          <Icon :name="s.status === 'applied' ? 'check' : s.status === 'error' ? 'close' : s.status === 'sending' ? 'refresh' : 'cloud-off-outline'" size="sm" :class="{ spin: s.status === 'sending' }" />
        </span>
        <div class="grow" style="min-width: 0">
          <div class="truncate">
            <RouterLink v-if="s.result?.item" :to="`/items/${s.result.item.id}`" class="strong">{{ s.result.item.name }}</RouterLink>
            <span v-else class="strong">{{ r.label }}</span>
            <span v-if="s.result?.item" class="code-tag" style="margin-left: 0.35rem">{{ s.result.item.code }}</span>
          </div>
          <div class="small" :class="s.status === 'error' ? 'error' : 'muted'">
            {{ s.status === 'error' ? s.error : s.status === 'queued' ? 'Saved on this device - will be sent when online' : r.sub }}
            <StatusChip v-if="s.result?.item?.status && !(r.sub || '').includes(s.result.item.status.name)" :status="s.result.item.status" />
            <span v-if="s.result?.merged" class="chip tiny">added to existing stock</span>
          </div>
        </div>
        <button v-if="s.result?.item && s.status === 'applied'" class="btn ghost icon-only small" type="button" title="Print label" @click="emit('print', s.result.item)">
          <Icon name="printer" size="sm" />
        </button>
      </template>
    </div>
  </div>
</template>
