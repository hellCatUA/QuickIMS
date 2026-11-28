<script setup>
// Sticky bar of a scanner settings tab: unsaved changes ("Save to scanner" / "Discard") and
// temporary values the scanner is using that differ from its saved settings (keep / undo).
// Test ids: `${prefix}-save`, `${prefix}-discard`, `${prefix}-temp-keep`, `${prefix}-temp-undo`.
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { applySettings, hw } from '@/lib/scanner/honeywell'
import { toast, toastError, vLiftToasts } from '@/lib/ui'
import { describeChange, problemsOf } from './scannerPage'

const props = defineProps({
  draft: { type: Object, required: true },
  keys: { type: Array, default: () => [] }, // scanner keys of the tab (for temporary differences)
  prefix: { type: String, required: true },
  disabled: { type: Boolean, default: false }, // saving is not possible right now
})
const emit = defineEmits(['save', 'discard'])
const working = ref(false)

// Active value != saved value, not caused by a try of this draft (e.g. a temporary command
// from elsewhere, or a test that could not be undone).
const temp = computed(() =>
  props.keys
    .filter((k) => hw.values[k] != null && hw.saved[k] != null && String(hw.values[k]) !== String(hw.saved[k]) && !(k in props.draft.tried))
    .map((k) => ({ key: k, now: describeChange(k, hw.saved[k], hw.values[k]) })),
)
const show = computed(() => props.draft.dirty || props.draft.testing || temp.value.length > 0)
const summaryText = computed(() => props.draft.summary.map((c) => `${c.label}: ${c.fromLabel} → ${c.toLabel}`).join(' · '))

async function tempAction(keep) {
  const values = Object.fromEntries(temp.value.map((t) => [t.key, keep ? hw.values[t.key] : hw.saved[t.key]]))
  working.value = true
  try {
    const r = await applySettings(values, { temporary: !keep })
    const bad = problemsOf(r)
    if (bad) toast(`Not done - ${bad}`, 'err')
    else toast(keep ? 'Saved on the scanner' : 'The scanner uses its saved settings again', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}
</script>

<template>
  <!-- Buttons first. v-lift-toasts: toasts appear above the bar while it is shown, never over its buttons. -->
  <div v-if="show" v-lift-toasts class="selbar save-bar" role="region" aria-label="Unsaved scanner changes" :data-testid="`${prefix}-savebar`">
    <div v-if="temp.length" class="save-bar-row">
      <div class="bar-actions">
        <button class="btn small" type="button" :data-testid="`${prefix}-temp-undo`" :disabled="disabled || working" @click="tempAction(false)">Use saved</button>
        <button class="btn small" type="button" :data-testid="`${prefix}-temp-keep`" :disabled="disabled || working" @click="tempAction(true)">Save them</button>
      </div>
      <div class="bar-text">
        <strong><Icon name="alert-outline" size="sm" /> The scanner is using temporary values</strong>
        <div class="tiny">
          Until it is switched off: <template v-for="(t, i) in temp" :key="t.key">{{ i ? ' · ' : '' }}{{ t.now.label }} {{ t.now.toLabel }} (saved: {{ t.now.fromLabel }})</template>
        </div>
      </div>
    </div>
    <div v-if="draft.dirty || draft.testing" class="save-bar-row">
      <div class="bar-actions">
        <button class="btn small save" type="button" :data-testid="`${prefix}-save`" :disabled="disabled || draft.busy || !draft.dirty" @click="emit('save')">
          <Icon :name="draft.busy ? 'sync' : 'check'" size="sm" :class="{ spin: draft.busy }" /> Save to scanner
        </button>
        <button class="btn small" type="button" :data-testid="`${prefix}-discard`" :disabled="draft.busy" @click="emit('discard')"><Icon name="undo" size="sm" /> Discard</button>
      </div>
      <div class="bar-text">
        <strong>{{ draft.dirty ? `${draft.count} unsaved ${draft.count === 1 ? 'change' : 'changes'}` : 'A test is still on the scanner' }}</strong>
        <div v-if="summaryText" class="tiny save-bar-sum" :title="summaryText">{{ summaryText }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* single-line column: a long summary must not widen the bar (a multi-line flex line grows to max-content) */
.save-bar { flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 0.4rem; margin-top: 0.5rem; }
.save-bar-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; min-width: 0; }
.bar-text { flex: 1 1 14rem; min-width: 0; }
.bar-text strong { display: inline-flex; align-items: center; gap: 0.3rem; }
.bar-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.save-bar-sum { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; }
.save-bar .btn.save { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.save-bar .btn.save:disabled { opacity: 0.6; }
</style>
