<script setup>
// Administration → Scan rules → "Test a scan" (design F3a): scan a device label (or type it) and see what the rules
// make of it, without saving anything: the raw scan with its control characters shown (⟨GS⟩ ⟨CR⟩ ⟨LF⟩ ⟨TAB⟩) and the AIM
// id that is removed, then the rule that fits and its values - or that no rule fits. The page sends scans here
// (test(value)); "For type" tries the rules of one item type, Any every enabled rule.
import { computed, ref } from 'vue'
import ScanField from '@/components/ScanField.vue'
import { applyRules, prepareScan, showControls } from '@/lib/scan/rules'
import { store } from '@/lib/store'
import { refLabel } from '@/lib/receive/batch'

const typeId = defineModel('typeId', { type: [Number, null], default: null })
const raw = ref('')
const input = ref('')

const prepared = computed(() => (raw.value ? prepareScan(raw.value) : null))
const hit = computed(() => (prepared.value ? applyRules(prepared.value, store.scanRules, { typeId: typeId.value ?? null }) : null))
const values = computed(() => Object.entries(hit.value?.values || {}).map(([ref, v]) => (ref === 'ignore' ? `Ignored: ${v}` : `${refLabel(ref, typeId.value)} = ${v}`)))

function test(value) {
  raw.value = String(value ?? '')
  input.value = prepareScan(raw.value).text
}
function onEnter(v) {
  if (String(v || '').trim()) test(v)
}
defineExpose({ test })
</script>

<template>
  <div class="card" data-testid="scan-tester">
    <h3 class="mb-s">Test a scan</h3>
    <div class="form-grid st-grid">
      <div class="field mb0">
        <label for="st-scan">Scan a device label to test the rules</label>
        <ScanField id="st-scan" v-model="input" code-mode placeholder="Scan or type, then Enter" @scan="(v) => test(v)" @enter="onEnter" />
      </div>
      <div class="field mb0">
        <label for="st-type">For type:</label>
        <select id="st-type" :value="typeId ?? ''" @change="typeId = $event.target.value ? Number($event.target.value) : null">
          <option value="">Any</option>
          <option v-for="t in store.itemTypes" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </div>
    </div>
    <div v-if="prepared" class="st-result" data-testid="scan-test-result">
      <div class="small st-raw"><span class="muted">Raw:</span> <span class="mono">{{ showControls(prepared.raw) }}</span><span v-if="prepared.aim" class="muted"> (AIM id {{ prepared.aim }} removed)</span></div>
      <div v-if="hit" class="small st-hit"><strong>Rule “{{ hit.rule.name }}”:</strong> {{ values.join(' · ') }}</div>
      <div v-else class="small st-miss">No rule fits. Receive puts it into the highlighted field; Quick scan saves it as the serial number.</div>
    </div>
  </div>
</template>

<style scoped>
.mb-s { margin-bottom: 0.6rem; }
.st-grid { grid-template-columns: 1fr; gap: 0.5rem 1rem; }
@media (min-width: 640px) { .st-grid { grid-template-columns: 1fr 220px; } }
.st-result { margin-top: 0.75rem; padding: 0.55rem 0.7rem; border-radius: var(--radius-sm); background: var(--bg-sunken); display: flex; flex-direction: column; gap: 0.3rem; }
.st-raw, .st-hit, .st-miss { overflow-wrap: anywhere; }
.st-hit strong { font-weight: 700; }
</style>
