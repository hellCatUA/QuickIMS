<script setup>
import { onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { get } from '@/lib/api'
import { find } from '@/lib/store'
import { fmtDate, fmtRelative } from '@/lib/ui'

const props = defineProps({
  entityType: { type: String, default: '' },
  entityId: { type: Number, default: null },
  limit: { type: Number, default: 30 },
  refreshKey: { type: Number, default: 0 },
})
const events = ref([])
const loading = ref(true)
const more = ref(false)

const ICON = {
  created: 'plus-circle', moved: 'swap-horizontal', status: 'check-circle', quantity: 'counter', updated: 'pencil',
  assigned: 'account-arrow-right', returned: 'account-arrow-left', printed: 'printer', identifier: 'barcode',
  identifier_removed: 'barcode', attachment: 'paperclip', attachment_removed: 'paperclip', archived: 'archive',
  restored: 'archive-outline', deleted: 'delete', audit: 'clipboard-check', workflow: 'play', note: 'text-box',
}

async function load(append = false) {
  loading.value = true
  try {
    const params = { entity_type: props.entityType || undefined, entity_id: props.entityId ?? undefined, limit: props.limit }
    if (append && events.value.length) params.before_id = Math.min(...events.value.map((e) => e.id))
    const rows = await get('/api/history', params)
    events.value = append ? [...events.value, ...rows] : rows
    more.value = rows.length === props.limit
  } catch {
    /* offline */
  } finally {
    loading.value = false
  }
}
onMounted(load)
watch(() => [props.entityId, props.refreshKey], () => load())
</script>

<template>
  <div>
    <ul class="timeline">
      <li v-for="e in events" :key="e.id">
        <Icon :name="ICON[e.action] || 'history'" size="sm" class="muted" />
        <div class="grow" style="min-width: 0">
          <div>
            <RouterLink v-if="!entityType && e.entity_label" :to="`/${e.entity_type === 'item' ? 'items' : 'locations'}/${e.entity_id}`" class="strong">
              {{ e.entity_label }}
            </RouterLink>
            <span v-if="!entityType && e.entity_label"> · </span>
            <span>{{ e.summary || e.action }}</span>
          </div>
          <div v-if="e.data?.note" class="small">“{{ e.data.note }}”</div>
          <div class="tiny muted">
            <span :title="fmtDate(e.occurred_at)">{{ fmtRelative(e.occurred_at) }}</span>
            <span v-if="e.user"> · {{ e.user.name }}</span>
            <span v-if="e.workflow_id && find.workflow(e.workflow_id)"> · {{ find.workflow(e.workflow_id).name }}</span>
          </div>
        </div>
      </li>
    </ul>
    <div v-if="loading" class="skeleton" style="height: 2.4rem"></div>
    <div v-else-if="!events.length" class="empty small">No history yet.</div>
    <button v-if="more && !loading" class="btn small block" type="button" @click="load(true)">Load older</button>
  </div>
</template>
