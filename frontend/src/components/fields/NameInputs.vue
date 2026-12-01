<script setup>
// The values a type's automatic name asks when scanning (design F1), e.g. "Name prefix": one scan field each, never
// filled in by itself (a scan into it is stored without AIM id and control characters). A chip "Last: LOT7" under it - the value used last for this type on this device - fills it
// with one tap, so a new batch cannot silently inherit the previous batch's prefix. With `typeIds` (Quick scan's
// "Set later") the asked values of all those types, each once. Renders nothing when no value is asked.
//
//   <NameInputs v-model="nameInput" :type-id="form.item_type_id" />
//   after saving: rememberInputs(typeId, nameInput)   (lib/fields/naming.js)
import { computed, ref } from 'vue'
import ScanField from '@/components/ScanField.vue'
import { askedInputsFor, cleanInputs, lastChip, lastInputsFor, MAX_INPUT } from '@/lib/fields/naming'
import { prepareScan } from '@/lib/scan/rules'

const model = defineModel({ type: Object, default: () => ({}) })
const props = defineProps({
  typeId: { type: Number, default: null },
  typeIds: { type: Array, default: null }, // several types: the union of their asked values
})

const ids = computed(() => (props.typeIds?.length ? props.typeIds : props.typeId !== null && props.typeId !== undefined ? [props.typeId] : []))
const asked = computed(() => askedInputsFor(ids.value))
// read when the types change, or on refresh() (after rememberInputs() while this stays on screen)
const version = ref(0)
const last = computed(() => (version.value >= 0 && asked.value.length ? lastInputsFor(ids.value) : {}))

function set(key, value) {
  const v = String(value ?? '').slice(0, MAX_INPUT)
  model.value = { ...(model.value || {}), [key]: v }
}
const valueOf = (key) => String((model.value || {})[key] ?? '')
const chip = (key) => lastChip(last.value, key, valueOf(key))
defineExpose({ values: () => cleanInputs(model.value), refresh: () => version.value++ })
</script>

<template>
  <div v-if="asked.length" class="name-inputs" data-testid="name-inputs">
    <div v-for="a in asked" :key="a.key" class="field name-input" :data-scan-key="`input.${a.key}`" :data-testid="`name-input-${a.key}`">
      <label :for="`ni-${a.key}`">{{ a.label }}</label>
      <ScanField :id="`ni-${a.key}`" :model-value="valueOf(a.key)" code-mode clearable @update:model-value="set(a.key, $event)" @scan="(v) => set(a.key, prepareScan(v).text)" />
      <button v-if="chip(a.key)" class="chip ni-last" type="button" :data-testid="`name-last-${a.key}`" :title="`Use ${chip(a.key)} again`" @click="set(a.key, chip(a.key))">
        Last: <span class="mono">{{ chip(a.key) }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.name-inputs { display: flex; flex-direction: column; gap: 0; min-width: 0; }
.name-input { margin-bottom: 0.6rem; }
.ni-last {
  align-self: flex-start; min-height: 32px; padding: 0.2rem 0.7rem; border: 1px solid var(--border-strong); cursor: pointer;
  font: inherit; font-size: 0.82rem; font-weight: 600; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
}
.ni-last:hover { background: var(--bg-hover); }
</style>
