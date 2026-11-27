<script setup>
// Renders inputs for custom field definitions. Code fields accept scanner input; the field
// that is "armed" receives the next scan when no input has focus.
import ScanField from './ScanField.vue'

const values = defineModel({ type: Object, default: () => ({}) })
defineProps({
  fields: { type: Array, required: true },
  errors: { type: Object, default: () => ({}) },
  armedKey: { type: String, default: '' },
  only: { type: String, default: 'all' }, // all | required
})
const emit = defineEmits(['scanned'])

function set(key, v) {
  values.value = { ...values.value, [key]: v }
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
      >
        <label :for="'f-' + f.key">{{ f.label }}<span v-if="f.unit" class="muted"> ({{ f.unit }})</span></label>
        <ScanField
          v-if="f.type === 'code'"
          :id="'f-' + f.key"
          :model-value="values[f.key] ?? ''"
          code-mode
          :replace-on-scan="true"
          :invalid="!!errors[f.key]"
          @update:model-value="set(f.key, $event)"
          @scan="emit('scanned', f.key)"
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
