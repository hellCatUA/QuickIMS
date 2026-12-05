<script setup>
// Inputs for workflow prompts (extra questions such as RMA number or tracking number).
// Like FieldInputs: the wrapper of each code question carries data-scan-key="p:<key>" (a scan that arrives while it has
// focus goes into it), and a scan read into a code question is cleaned in place and emits
// scanned(key, value, source, previous) - previous = its value before the scan, to put back when the page refuses it.
import TrackingChip from '@/components/TrackingChip.vue'
import ScanField from '@/components/ScanField.vue'
import { prepareScan } from '@/lib/scan/rules'
import { scanSettings } from '@/lib/scanner/settings'
import { detectTracking } from '@/lib/tracking'

const values = defineModel({ type: Object, default: () => ({}) })
defineProps({ prompts: { type: Array, required: true }, armedKey: { type: String, default: '' } })
const emit = defineEmits(['scanned'])

function set(k, v) {
  values.value = { ...values.value, [k]: v }
}
// the value before the newest run of quick changes = the value before a keyboard-mode scan typed into it
const before = {}
const changedAt = {}
function change(k, v) {
  const now = performance.now()
  const gap = Math.max(150, (Number(scanSettings.wedgeMaxGapMs) || 0) * 3)
  if (!(now - (changedAt[k] ?? -Infinity) <= gap)) before[k] = values.value[k] ?? ''
  changedAt[k] = now
  set(k, v)
}
function onScan(k, value, source) {
  const text = prepareScan(value).text
  if (text !== value) set(k, text)
  emit('scanned', k, text, source, before[k] ?? '')
}
const tracking = (p) => (p.target === 'identifier' && (p.identifier_kind || 'tracking') === 'tracking' && values.value[p.key] ? detectTracking(values.value[p.key])[0] : null)
</script>

<template>
  <div class="form-grid two">
    <div
      v-for="p in prompts"
      :key="p.key"
      class="field"
      :class="{ required: p.required, armed: armedKey === p.key }"
      :style="p.type === 'textarea' ? 'grid-column: 1 / -1' : ''"
      :data-scan-key="p.type === 'code' ? `p:${p.key}` : undefined"
    >
      <label>{{ p.label }}</label>
      <ScanField
        v-if="p.type === 'code'"
        :model-value="values[p.key] ?? ''"
        code-mode
        @update:model-value="change(p.key, $event)"
        @scan="(value, source) => onScan(p.key, value, source)"
      />
      <textarea v-else-if="p.type === 'textarea'" :value="values[p.key] ?? ''" rows="2" @input="set(p.key, $event.target.value)"></textarea>
      <select v-else-if="p.type === 'select'" :value="values[p.key] ?? ''" @change="set(p.key, $event.target.value)">
        <option value="">—</option><option v-for="o in p.options" :key="o" :value="o">{{ o }}</option>
      </select>
      <input v-else :type="{ number: 'number', date: 'date' }[p.type] || 'text'" :value="values[p.key] ?? ''" @input="set(p.key, $event.target.value)" />
      <TrackingChip v-if="tracking(p)" :t="tracking(p)" :show-number="false" />
      <span v-if="p.help" class="help">{{ p.help }}</span>
    </div>
  </div>
</template>
