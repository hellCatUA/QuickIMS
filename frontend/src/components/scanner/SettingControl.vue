<script setup>
// One Honeywell scanner setting (an entry of lib/scanner/honeywell/catalog.js) as a form control:
// bool -> checkbox, enum -> pill toggle (up to 4 short options) or select, int -> number input
// with preset chips, hz -> preset buttons plus a number input (min-max) when custom values are
// allowed. Emits Data strings; the parent decides when they go to the scanner (draft / save).
// Test ids: the control itself gets `testid`; buttons get `${testid}-${value}`.
import { computed, ref, watch } from 'vue'
import { valueLabel } from '@/lib/scanner/honeywell/catalog'

const props = defineProps({
  setting: { type: Object, required: true },
  modelValue: { type: String, default: null },
  disabled: { type: Boolean, default: false },
  allowCustom: { type: Boolean, default: true },
  testid: { type: String, default: '' },
})
const emit = defineEmits(['update:modelValue'])

const uid = `hw-setting-${props.setting.key}-${Math.random().toString(36).slice(2, 8)}`
const tid = computed(() => props.testid || `setting-${props.setting.key}`)
const known = computed(() => props.modelValue !== null && props.modelValue !== undefined)
const isDefault = (v) => String(v) === String(props.setting.default)

// Options plus the current value when the scanner reports one QuickIMS does not list.
const options = computed(() => {
  const list = props.setting.options || []
  if (known.value && !list.some((o) => o.value === props.modelValue)) return [...list, { value: props.modelValue, label: `Other (${props.modelValue})` }]
  return list
})
const pill = computed(() => props.setting.type === 'enum' && options.value.length <= 4 && options.value.every((o) => o.label.length <= 14))
const presets = computed(() => props.setting.presets || [])
const isPresetValue = computed(() => presets.value.some((p) => p.value === props.modelValue))
const showNumber = computed(() => props.allowCustom && (props.setting.type === 'int' || props.setting.type === 'hz'))
const rangeText = computed(() => `${props.setting.min}-${props.setting.max}${props.setting.unit ? ' ' + props.setting.unit : ''}`)

const draft = ref('')
watch(
  () => props.modelValue,
  (v) => (draft.value = v ?? ''),
  { immediate: true },
)
const validNumber = (v) => /^\d+$/.test(String(v).trim()) && Number(v) >= props.setting.min && Number(v) <= props.setting.max
const invalid = computed(() => showNumber.value && draft.value !== '' && !validNumber(draft.value))

function set(value) {
  if (props.disabled) return
  emit('update:modelValue', String(value))
}
function onNumber(e) {
  draft.value = e.target.value
  if (validNumber(draft.value)) set(String(Number(draft.value)))
}
function onNumberBlur() {
  if (invalid.value || draft.value === '') draft.value = props.modelValue ?? ''
}
</script>

<template>
  <div class="field" :data-setting="setting.key">
    <template v-if="setting.type === 'bool'">
      <label class="check">
        <input
          :id="uid"
          type="checkbox"
          :data-testid="tid"
          :checked="modelValue === setting.on"
          :indeterminate.prop="!known"
          :disabled="disabled"
          @change="set($event.target.checked ? setting.on : setting.off)"
        />
        {{ setting.label }}
        <span v-if="!known" class="muted tiny">(not read yet)</span>
      </label>
    </template>

    <template v-else>
      <label :for="pill || setting.type === 'hz' && !showNumber ? undefined : uid">
        {{ setting.label }}<template v-if="setting.unit && setting.type === 'int'"> ({{ setting.unit }})</template><template v-if="!known">{{ ' ' }}<span class="muted tiny">(not read yet)</span></template>
      </label>

      <div v-if="setting.type === 'enum' && pill" class="pill-toggle" role="group" :aria-label="setting.label" :data-testid="tid" style="align-self: flex-start">
        <button
          v-for="o in options"
          :key="o.value"
          type="button"
          :class="{ on: modelValue === o.value }"
          :aria-pressed="modelValue === o.value"
          :title="isDefault(o.value) ? 'Factory default' : undefined"
          :disabled="disabled"
          :data-testid="`${tid}-${o.value}`"
          @click="set(o.value)"
        >{{ o.label }}<template v-if="isDefault(o.value)"> *</template></button>
      </div>

      <select v-else-if="setting.type === 'enum'" :id="uid" :data-testid="tid" :value="known ? modelValue : ''" :disabled="disabled" @change="set($event.target.value)">
        <option v-if="!known" value="" disabled>Not read yet</option>
        <option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}{{ isDefault(o.value) ? ' (default)' : '' }}</option>
      </select>

      <div v-else class="row wrap">
        <div v-if="setting.type === 'hz'" class="pill-toggle" role="group" :aria-label="setting.label" :data-testid="showNumber ? undefined : tid">
          <button
            v-for="p in presets"
            :key="p.value"
            type="button"
            :class="{ on: modelValue === p.value }"
            :aria-pressed="modelValue === p.value"
            :title="isDefault(p.value) ? 'Factory default' : undefined"
            :disabled="disabled"
            :data-testid="`${tid}-${p.value}`"
            @click="set(p.value)"
          >{{ p.label }}<template v-if="isDefault(p.value)"> *</template></button>
        </div>
        <input
          v-if="showNumber"
          :id="uid"
          type="number"
          inputmode="numeric"
          :data-testid="tid"
          :min="setting.min"
          :max="setting.max"
          step="1"
          :value="draft"
          :class="{ invalid }"
          :disabled="disabled"
          :aria-label="`${setting.label} (${rangeText})`"
          style="width: 8.5rem"
          @input="onNumber"
          @blur="onNumberBlur"
        />
        <template v-if="setting.type === 'int'">
          <button
            v-for="p in presets"
            :key="p.value"
            type="button"
            class="btn small"
            :class="{ primary: modelValue === p.value }"
            :aria-pressed="modelValue === p.value"
            :title="isDefault(p.value) ? 'Factory default' : undefined"
            :disabled="disabled"
            :data-testid="`${tid}-${p.value}`"
            @click="set(p.value)"
          >{{ p.label }}<template v-if="isDefault(p.value)"> *</template></button>
        </template>
        <span v-if="setting.type === 'hz' && known && !isPresetValue && !showNumber" class="chip info">Custom: {{ modelValue }} Hz</span>
      </div>
    </template>

    <span v-if="invalid" class="error">Enter a whole number from {{ rangeText }}.</span>
    <span v-if="setting.help" class="help">{{ setting.help }}</span>
    <span v-if="setting.customNote && showNumber && setting.type === 'hz'" class="help">{{ setting.customNote }}</span>
    <span class="help">
      Factory default: {{ valueLabel(setting.key, setting.default) }}<template v-if="setting.page"> · User Guide p. {{ setting.page }}</template>
    </span>
  </div>
</template>
