<script setup>
// Adds a ready-made template set from the server (GET/POST /api/label-templates/presets), e.g. "roll40":
// 32 mm wide templates for a 40 mm roll (BIXOLON SRP-S300). Existing templates (same name) are not changed.
import { computed, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { get, post } from '@/lib/api'
import { loadBootstrap } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const props = defineProps({ preset: { type: String, default: 'roll40' } })
const emit = defineEmits(['close', 'added'])

const TARGETS = { item: 'Items', location: 'Locations', blank: 'Pre-printed labels', any: 'Anything' }
const info = ref(null)
const loadError = ref('')
const makeDefault = ref(false)
const busy = ref(false)

onMounted(async () => {
  try {
    info.value = (await get('/api/label-templates/presets')).find((x) => x.key === props.preset) || null
    if (!info.value) loadError.value = 'This template set is not available on the server.'
  } catch (e) {
    loadError.value = e.message
  }
})
const missing = computed(() => (info.value?.templates || []).filter((t) => !t.exists).length)

async function add() {
  busy.value = true
  try {
    const r = await post('/api/label-templates/presets', { preset: props.preset, make_default: makeDefault.value })
    await loadBootstrap()
    const parts = [r.created.length ? `Added ${r.created.length} template${r.created.length === 1 ? '' : 's'}` : 'The templates were already there']
    if (r.defaults.length) parts.push(`${r.defaults.length} now default`)
    toast(parts.join(', '), 'ok')
    emit('added', r)
    emit('close')
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal title="Add 40 mm roll templates" @close="emit('close')">
    <div v-if="loadError" class="notice error small"><Icon name="alert-circle" size="sm" /><div>{{ loadError }}</div></div>
    <template v-else-if="info">
      <p class="small">{{ info.description }}</p>
      <div class="card flush" data-testid="preset-templates">
        <div v-for="t in info.templates" :key="t.name" class="list-item">
          <Icon name="label-outline" class="muted" />
          <span class="grow"><span class="title">{{ t.name }}</span><span class="sub">{{ TARGETS[t.target] || t.target }} · {{ t.width_mm }}×{{ t.height_mm }} mm</span></span>
          <span v-if="t.is_default" class="chip tiny info">default</span>
          <span v-if="t.exists" class="chip tiny">already there</span>
          <span v-else class="chip tiny ok">new</span>
        </div>
      </div>
      <label class="check"><input v-model="makeDefault" type="checkbox" data-testid="preset-make-default" /> Make them the defaults for items, locations and pre-printed labels</label>
      <p class="small muted mt mb0">Templates that already exist with the same name are not changed. You can edit the new ones like any other template.</p>
    </template>
    <p v-else class="muted small">Loading…</p>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="busy || !info || (!missing && !makeDefault)" data-testid="preset-add" @click="add">
        <Icon name="plus" size="sm" /> {{ missing ? `Add ${missing} template${missing === 1 ? '' : 's'}` : 'Make default' }}
      </button>
    </template>
  </Modal>
</template>
