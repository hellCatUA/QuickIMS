<script setup>
// One chip per label element, named by its content ("QR code", "Name", "Serial number", "Line"): on a phone the way to
// select an element too small to tap on the canvas. A chip with a warning from the layout check is marked.
import Icon from '@/components/Icon.vue'

defineProps({
  elements: { type: Array, required: true },
  names: { type: Array, required: true }, // the chip text per element
  selected: { type: Number, default: -1 },
  warned: { type: Array, default: () => [] }, // per element: a warning or an error from the layout check
  label: { type: String, default: '' }, // a small label before the chips ("Elements")
})
const emit = defineEmits(['select'])

const ICONS = { qr: 'qrcode', code128: 'barcode', text: 'format-text', line: 'minus', rect: 'vector-square' }
</script>

<template>
  <div class="ec" role="listbox" :aria-label="label || 'Elements'" data-testid="element-chips">
    <span v-if="label" class="small muted ec-label" aria-hidden="true">{{ label }}</span>
    <button
      v-for="(el, i) in elements"
      :key="el._id ?? i"
      class="ec-chip"
      :class="{ on: i === selected, warn: warned[i] }"
      type="button"
      role="option"
      :aria-selected="i === selected"
      :data-testid="`element-chip-${i}`"
      @click="emit('select', i === selected ? -1 : i, $event)"
    >
      <Icon :name="ICONS[el.type] || 'shape'" size="sm" class="ec-icon" />
      <span class="ec-name">{{ names[i] }}</span>
      <Icon v-if="warned[i]" name="alert-outline" size="sm" class="ec-warn" />
    </button>
    <span v-if="!elements.length" class="muted small">No elements yet – add one below.</span>
  </div>
</template>

<style scoped>
.ec { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; min-width: 0; }
.ec-label { margin-right: 0.15rem; }
.ec-chip {
  display: inline-flex; align-items: center; gap: 0.3rem; max-width: 100%; min-height: 36px; padding: 0.2rem 0.65rem;
  border: 1px solid var(--border-strong); border-radius: 999px; background: var(--bg-elev); color: var(--text);
  font: inherit; font-size: 0.86rem; font-weight: 600; cursor: pointer;
}
.ec-chip:hover { background: var(--bg-hover); }
.ec-chip.on { border-color: var(--accent); background: var(--accent-soft); }
.ec-chip.warn { border-color: var(--danger); }
.ec-icon { color: var(--text-muted); }
.ec-chip.on .ec-icon { color: var(--accent); }
.ec-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ec-warn { color: var(--danger); }
</style>
