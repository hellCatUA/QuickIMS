<script setup>
// Administration → Scan rules → "Add common rules" (design F3a): tick the rules for the labels your devices carry; each
// ticked line adds one rule at the end of the list. They are added in an order that keeps them working together (a rule
// that reads several named values comes before the "Text after" rules, which would take the rest of an "SN:…;MAC:…"
// line as the serial number - lib/scan/rules.js COMMON_RULES rank).
import { computed, ref } from 'vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { post } from '@/lib/api'
import { COMMON_RULES, sameRule } from '@/lib/scan/rules'
import { store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const emit = defineEmits(['close', 'added'])
const ticked = ref(new Set())
const busy = ref(false)
// the common rules the list has already: by what they do, not by name (the rule editor suggests the same names)
const have = computed(() => new Set(COMMON_RULES.filter((c) => store.scanRules.some((r) => sameRule(r, c.rule))).map((c) => c.id)))
const n = computed(() => ticked.value.size)

function toggle(id) {
  const next = new Set(ticked.value)
  next.has(id) ? next.delete(id) : next.add(id)
  ticked.value = next
}
async function add() {
  busy.value = true
  let added = 0
  try {
    for (const c of [...COMMON_RULES].sort((a, b) => a.rank - b.rank)) {
      if (!ticked.value.has(c.id)) continue
      await post('/api/scan-rules', JSON.parse(JSON.stringify(c.rule)))
      added++
    }
    toast(`${added} ${added === 1 ? 'rule' : 'rules'} added`, 'ok')
    emit('added')
  } catch (e) {
    toastError(e)
    if (added) emit('added')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <PopSheet title="Add common rules" :width="480" testid="common-rules" @close="emit('close')">
    <p class="small muted">Tick the labels your devices carry. Each ticked line adds one rule at the end of the list.</p>
    <div class="cr-list">
      <label v-for="c in COMMON_RULES" :key="c.id" class="cr-item" :data-rule="c.id">
        <input type="checkbox" :checked="ticked.has(c.id)" @change="toggle(c.id)" />
        <span class="cr-text">
          <span class="cr-label">{{ c.label }}</span>
          <span v-if="c.help" class="small muted">{{ c.help }}</span>
          <span v-if="have.has(c.id)" class="small muted">In the list already</span>
        </span>
      </label>
    </div>
    <template #foot>
      <span class="spacer"></span>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" type="button" :disabled="!n || busy" data-testid="common-rules-add" @click="add">Add {{ n }} {{ n === 1 ? 'rule' : 'rules' }}</button>
    </template>
  </PopSheet>
</template>

<style scoped>
.cr-list { display: flex; flex-direction: column; gap: 0.15rem; }
.cr-item { display: flex; gap: 0.6rem; align-items: flex-start; padding: 0.5rem 0.4rem; border-radius: var(--radius-sm); cursor: pointer; min-height: 44px; }
.cr-item:hover { background: var(--bg-hover); }
.cr-item input { margin-top: 0.15rem; flex-shrink: 0; }
.cr-text { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
.cr-label { font-weight: 600; overflow-wrap: anywhere; }
</style>
