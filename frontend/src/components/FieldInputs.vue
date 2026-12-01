<script setup>
// Renders inputs for custom field definitions. Code fields accept scanner input; the field
// that is "armed" receives the next scan when no input has focus.
// - The wrapper of each field a scan can go into (types code, text, url, email) carries data-scan-key="f:<key>": a page
//   that routes scans itself sends a scan that arrives while such a field has focus into it
//   (document.activeElement?.closest('[data-scan-key]')).
// - A scan read into a code field (keyboard-mode scanner, camera, the scanner's trigger button) is cleaned in place (AIM id
//   and control characters removed, lib/scan/rules.js prepareScan().text) and emits scanned(key, value, source, previous):
//   value = the cleaned value now in the field, source = 'keyboard' | 'camera' | 'serial', previous = the field's value
//   before the scan, to put back when the page refuses the scan (e.g. a double scan).
import ScanField from './ScanField.vue'
import { prepareScan } from '@/lib/scan/rules'
import { scanSettings } from '@/lib/scanner/settings'

const values = defineModel({ type: Object, default: () => ({}) })
defineProps({
  fields: { type: Array, required: true },
  errors: { type: Object, default: () => ({}) },
  armedKey: { type: String, default: '' },
  only: { type: String, default: 'all' }, // all | required
})
const emit = defineEmits(['scanned'])
const SCAN_TYPES = ['code', 'text', 'url', 'email']

function set(key, v) {
  values.value = { ...values.value, [key]: v }
}

// A keyboard-mode scan types into the field before it replaces the whole value: the value before the newest run of
// quick changes is the one the field had before the scan.
const before = {}
const changedAt = {}
function change(key, v) {
  const now = performance.now()
  const gap = Math.max(150, (Number(scanSettings.wedgeMaxGapMs) || 0) * 3)
  if (!(now - (changedAt[key] ?? -Infinity) <= gap)) before[key] = values.value[key] ?? ''
  changedAt[key] = now
  set(key, v)
}
function onScan(key, value, source) {
  const text = prepareScan(value).text
  if (text !== value) set(key, text)
  emit('scanned', key, text, source, before[key] ?? '')
}
function toggleMulti(key, opt) {
  const cur = Array.isArray(values.value[key]) ? [...values.value[key]] : []
  const i = cur.indexOf(opt)
  i >= 0 ? cur.splice(i, 1) : cur.push(opt)
  set(key, cur)
}
</script>

<template>
  <div class="form-grid two">
    <template v-for="f in fields" :key="f.key">
      <div
        v-if="only === 'all' || f.required"
        class="field"
        :class="{ required: f.required, armed: armedKey === f.key }"
        :style="f.type === 'textarea' ? 'grid-column: 1 / -1' : ''"
        :data-scan-key="SCAN_TYPES.includes(f.type) ? `f:${f.key}` : undefined"
      >
        <label :for="'f-' + f.key">{{ f.label }}<span v-if="f.unit" class="muted"> ({{ f.unit }})</span></label>
        <ScanField
          v-if="f.type === 'code'"
          :id="'f-' + f.key"
          :model-value="values[f.key] ?? ''"
          code-mode
          :replace-on-scan="true"
          :invalid="!!errors[f.key]"
          @update:model-value="change(f.key, $event)"
          @scan="(value, source) => onScan(f.key, value, source)"
        />
        <textarea
          v-else-if="f.type === 'textarea'"
          :id="'f-' + f.key"
          :value="values[f.key] ?? ''"
          :class="{ invalid: errors[f.key] }"
          @input="set(f.key, $event.target.value)"
        ></textarea>
        <select
          v-else-if="f.type === 'select'"
          :id="'f-' + f.key"
          :value="values[f.key] ?? ''"
          :class="{ invalid: errors[f.key] }"
          @change="set(f.key, $event.target.value)"
        >
          <option value="">—</option>
          <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
        </select>
        <div v-else-if="f.type === 'multiselect'" class="row wrap">
          <label v-for="o in f.options" :key="o" class="check">
            <input type="checkbox" :checked="(values[f.key] || []).includes(o)" @change="toggleMulti(f.key, o)" /> {{ o }}
          </label>
        </div>
        <label v-else-if="f.type === 'boolean'" class="check">
          <input type="checkbox" :checked="!!values[f.key]" @change="set(f.key, $event.target.checked)" /> Yes
        </label>
        <input
          v-else
          :id="'f-' + f.key"
          :type="{ number: 'number', integer: 'number', date: 'date', url: 'url', email: 'email' }[f.type] || 'text'"
          :step="f.type === 'integer' ? 1 : f.type === 'number' ? 'any' : undefined"
          :value="values[f.key] ?? ''"
          :class="{ invalid: errors[f.key] }"
          @input="set(f.key, $event.target.value)"
        />
        <span v-if="errors[f.key]" class="error">{{ errors[f.key] }}</span>
        <span v-else-if="f.help" class="help">{{ f.help }}</span>
      </div>
    </template>
  </div>
</template>
