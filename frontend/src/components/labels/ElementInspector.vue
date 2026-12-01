<script setup>
// The selected label element's settings (design F4 Inspector). Text: the content as chips (TemplateComposer, no {{…}}
// to type), size, bold, font, alignment, lines, how far long text may shrink, position and size ("To the right edge" /
// "To the bottom edge" = 0); QR code and barcode: the content from the field picker, size, error correction, quiet
// zone; lines and boxes: geometry and thickness. Warnings from the layout check come first. Changes go out as
// update(patch); the editor applies them (and keeps the undo steps).
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import FieldPicker from '@/components/fields/FieldPicker.vue'
import TemplateComposer from '@/components/fields/TemplateComposer.vue'
import { check, parse } from '@/lib/fields/template'
import { elementBox, fieldToken, isShrinkNote, num, round3 } from '@/lib/labels/geom'

const props = defineProps({
  element: { type: Object, required: true },
  index: { type: Number, required: true },
  count: { type: Number, required: true },
  name: { type: String, default: '' }, // the chip name, as the heading
  target: { type: String, default: 'item' }, // item | location | blank
  width: { type: Number, required: true }, // the label, mm
  height: { type: Number, required: true },
  entry: { type: Object, default: null }, // the layout check's entry for this element (warnings, error), when current
  context: { type: Object, default: null }, // the preview's context
})
const emit = defineEmits(['update', 'duplicate', 'forward', 'back', 'remove'])

const el = computed(() => props.element)
const kind = computed(() => el.value.type)
const box = computed(() => elementBox(el.value, props.width, props.height))
const set = (patch) => emit('update', patch)
const TITLES = { text: 'Text', qr: 'QR code', code128: 'Barcode (Code 128)', line: 'Line', rect: 'Box' }
const ICONS = { qr: 'qrcode', code128: 'barcode', text: 'format-text', line: 'minus', rect: 'vector-square' }
const uid = computed(() => `ei-${el.value._id ?? props.index}`)

// ---- numbers ------------------------------------------------------------------------------------------------------
const fmt = (v) => (Number.isFinite(Number(v)) ? String(round3(v)) : '')
/** A typed number: kept within [min, max], 3 decimals; an empty or half-typed box changes nothing. */
function onNum(key, e, { min = -1000, max = 1000 } = {}) {
  const raw = String(e.target.value).trim()
  if (raw === '') return
  const v = Number(raw)
  if (!Number.isFinite(v)) return
  set({ [key]: round3(Math.min(Math.max(v, min), max)) })
}
/** Leaving a box that holds nothing usable shows the value again. */
function resync(e, value) {
  if (String(e.target.value).trim() === '' || !Number.isFinite(Number(e.target.value))) e.target.value = fmt(value)
}
function step(key, delta, { min, max, def }) {
  set({ [key]: round3(Math.min(Math.max(num(el.value, key, def) + delta, min), max)) })
}

// ---- text ---------------------------------------------------------------------------------------------------------
const composerTarget = computed(() => (props.target === 'any' ? 'item' : props.target))
const toRight = computed(() => !num(el.value, 'w'))
const toBottom = computed(() => !num(el.value, 'h'))
function setToRight(on) {
  set({ w: on ? 0 : round3(box.value.w) })
}
function setToBottom(on) {
  set({ h: on ? 0 : round3(box.value.h) })
}
const LINES = [[1, '1'], [2, '2'], [3, '3'], [0, 'Any']]
const lines = computed(() => {
  const v = num(el.value, 'max_lines', 0)
  return LINES.some(([n]) => n === v) ? LINES : [...LINES.slice(0, 3), [v, String(v)], LINES[3]]
})

// ---- QR code and barcode content --------------------------------------------------------------------------------------
const data = computed(() => el.value.data || '{{code}}') // the renderer's default
/** The field the content is, when it is exactly one plain field ({{ident.serial}}); else null (edited as text). */
const contentPath = computed(() => {
  const parts = parse(data.value)
  const p = parts[0]
  if (parts.length !== 1 || p.kind !== 'field' || p.custom || p.or || p.case || p.required || p.before || p.after) return null
  return p.path
})
const rawOpen = ref(false)
const showRaw = computed(() => rawOpen.value || contentPath.value === null)
const problems = computed(() => check(data.value))
const RAW_HELP = 'Text and {{…}} fields, as in a label text.'
function pickContent(path) {
  if (path) set({ data: fieldToken(path) })
}

// ---- warnings ------------------------------------------------------------------------------------------------------
const notes = computed(() => {
  const e = props.entry
  if (!e) return []
  // a text that shrank to fit and prints whole is a muted note; everything else is a problem to fix
  return [
    ...(e.error ? [{ text: e.error, kind: 'error' }] : []),
    ...(e.warnings || []).map((text) => (isShrinkNote(e, text) ? { text: `${text} to fit - it prints whole`, kind: 'info' } : { text, kind: 'warn' })),
  ]
})
</script>

<template>
  <div class="ei" :data-testid="`inspector-${kind}`">
    <div class="ei-head">
      <Icon :name="ICONS[kind] || 'shape'" size="sm" class="ei-icon" />
      <h3 class="ei-title">{{ name || TITLES[kind] }}</h3>
      <span class="muted small">{{ TITLES[kind] }}</span>
    </div>
    <ul v-if="notes.length" class="ei-notes" data-testid="inspector-warnings">
      <li v-for="(n, i) in notes" :key="i" :class="n.kind"><Icon :name="n.kind === 'info' ? 'information-outline' : 'alert-outline'" size="sm" /> {{ n.text }}</li>
    </ul>

    <!-- text -->
    <template v-if="kind === 'text'">
      <div class="field">
        <span class="label">Content</span>
        <TemplateComposer :key="uid" :model-value="el.text || ''" use="label" :target="composerTarget" :context="context" @update:model-value="(t) => set({ text: t })" />
      </div>
      <div class="field">
        <label :for="`${uid}-size`">Size (pt)</label>
        <div class="ei-stepper">
          <button class="btn small icon-only" type="button" title="Smaller" @click="step('size', -0.5, { min: 4, max: 72, def: 8 })"><Icon name="minus" size="sm" /></button>
          <input :id="`${uid}-size`" type="number" min="4" max="72" step="0.5" inputmode="decimal" :value="fmt(num(el, 'size', 8))" data-testid="inspector-size" @input="onNum('size', $event, { min: 4, max: 72 })" @blur="resync($event, num(el, 'size', 8))" />
          <button class="btn small icon-only" type="button" title="Bigger" @click="step('size', 0.5, { min: 4, max: 72, def: 8 })"><Icon name="plus" size="sm" /></button>
          <label class="check ei-bold"><input type="checkbox" :checked="!!el.bold" @change="set({ bold: $event.target.checked })" /> Bold</label>
        </div>
      </div>
      <div class="field">
        <span class="label">Font</span>
        <div class="pill-toggle ei-pills">
          <button v-for="[v, label] in [['sans', 'Sans'], ['condensed', 'Condensed'], ['mono', 'Mono']]" :key="v" type="button" :class="{ on: (el.font || 'sans') === v }" @click="set({ font: v })">{{ label }}</button>
        </div>
      </div>
      <div class="field">
        <span class="label">Align</span>
        <div class="pill-toggle ei-pills">
          <button v-for="[v, label] in [['left', 'Left'], ['center', 'Center'], ['right', 'Right']]" :key="v" type="button" :class="{ on: (el.align || 'left') === v }" @click="set({ align: v })">{{ label }}</button>
        </div>
      </div>
      <div class="field">
        <span class="label">Vertical</span>
        <div class="pill-toggle ei-pills">
          <button v-for="[v, label] in [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']]" :key="v" type="button" :class="{ on: (el.valign || 'top') === v }" @click="set({ valign: v })">{{ label }}</button>
        </div>
      </div>
      <div class="field">
        <span class="label">Lines</span>
        <div class="pill-toggle ei-pills">
          <button v-for="[v, label] in lines" :key="v" type="button" :class="{ on: num(el, 'max_lines', 0) === v }" :data-testid="`inspector-lines-${v}`" @click="set({ max_lines: v })">{{ label }}</button>
        </div>
      </div>
      <div class="field">
        <label :for="`${uid}-min`">Shrink long text down to (pt)</label>
        <input :id="`${uid}-min`" class="ei-short" type="number" min="1" max="72" step="0.5" inputmode="decimal" :value="fmt(num(el, 'min_size', 4))" @input="onNum('min_size', $event, { min: 1, max: 72 })" @blur="resync($event, num(el, 'min_size', 4))" />
      </div>
    </template>

    <!-- QR code, barcode: the content -->
    <div v-if="kind === 'qr' || kind === 'code128'" class="field">
      <span class="label">Content</span>
      <FieldPicker v-if="contentPath !== null" :model-value="contentPath" :target="composerTarget" use="label" :context="context" title="Content" @pick="pickContent" />
      <template v-if="showRaw">
        <input class="mono" :value="data" spellcheck="false" autocomplete="off" aria-label="Content as text" data-testid="inspector-raw-content" @input="set({ data: $event.target.value })" />
        <span class="small" :class="problems.length ? 'error' : 'muted'">{{ problems.length ? problems.join(' · ') : RAW_HELP }}</span>
      </template>
      <button class="btn ghost small ei-raw" type="button" :aria-expanded="showRaw" @click="rawOpen = !rawOpen">
        <Icon :name="showRaw ? 'chevron-down' : 'chevron-right'" size="sm" /> Edit as text
      </button>
    </div>
    <div v-if="kind === 'qr'" class="ei-grid">
      <div class="field">
        <label :for="`${uid}-qsize`">Size (mm)</label>
        <input :id="`${uid}-qsize`" type="number" min="3" max="300" step="0.5" inputmode="decimal" :value="fmt(num(el, 'size', 20))" @input="onNum('size', $event, { min: 1, max: 300 })" @blur="resync($event, num(el, 'size', 20))" />
      </div>
      <div class="field">
        <label :for="`${uid}-quiet`">Quiet zone (modules)</label>
        <select :id="`${uid}-quiet`" :value="Math.max(0, Math.min(4, Math.round(num(el, 'quiet', 1))))" @change="set({ quiet: Number($event.target.value) })">
          <option v-for="n in [0, 1, 2, 3, 4]" :key="n" :value="n">{{ n }}</option>
        </select>
      </div>
      <div class="field ei-wide">
        <span class="label">Error correction</span>
        <div class="pill-toggle ei-pills">
          <button v-for="v in ['L', 'M', 'Q', 'H']" :key="v" type="button" :class="{ on: String(el.ecc || 'M').toUpperCase() === v }" @click="set({ ecc: v })">{{ v }}</button>
        </div>
      </div>
    </div>

    <!-- position and size -->
    <div class="ei-grid ei-geo">
      <div class="field">
        <label :for="`${uid}-x`">X (mm)</label>
        <input :id="`${uid}-x`" type="number" step="0.1" inputmode="decimal" :value="fmt(num(el, 'x'))" data-testid="inspector-x" @input="onNum('x', $event)" @blur="resync($event, num(el, 'x'))" />
      </div>
      <div class="field">
        <label :for="`${uid}-y`">Y (mm)</label>
        <input :id="`${uid}-y`" type="number" step="0.1" inputmode="decimal" :value="fmt(num(el, 'y'))" data-testid="inspector-y" @input="onNum('y', $event)" @blur="resync($event, num(el, 'y'))" />
      </div>
      <template v-if="kind !== 'qr'">
        <div class="field">
          <label :for="`${uid}-w`">Width (mm)</label>
          <input :id="`${uid}-w`" type="number" step="0.1" inputmode="decimal" :disabled="kind === 'text' && toRight" :value="fmt(kind === 'text' && toRight ? box.w : num(el, 'w', kind === 'code128' ? 30 : kind === 'rect' ? 10 : 0))" data-testid="inspector-w" @input="onNum('w', $event, { min: kind === 'line' ? -1000 : 0 })" @blur="resync($event, num(el, 'w'))" />
          <label v-if="kind === 'text'" class="check small"><input type="checkbox" :checked="toRight" @change="setToRight($event.target.checked)" /> To the right edge</label>
        </div>
        <div class="field">
          <label :for="`${uid}-h`">Height (mm)</label>
          <input :id="`${uid}-h`" type="number" step="0.1" inputmode="decimal" :disabled="kind === 'text' && toBottom" :value="fmt(kind === 'text' && toBottom ? box.h : num(el, 'h', kind === 'code128' ? 8 : kind === 'rect' ? 10 : 0))" data-testid="inspector-h" @input="onNum('h', $event, { min: kind === 'line' ? -1000 : 0 })" @blur="resync($event, num(el, 'h'))" />
          <label v-if="kind === 'text'" class="check small"><input type="checkbox" :checked="toBottom" @change="setToBottom($event.target.checked)" /> To the bottom edge</label>
        </div>
      </template>
      <template v-if="kind === 'line' || kind === 'rect'">
        <div class="field">
          <label :for="`${uid}-t`">Thickness (mm)</label>
          <input :id="`${uid}-t`" type="number" min="0.1" max="10" step="0.1" inputmode="decimal" :value="fmt(num(el, 'thickness', 0.3))" @input="onNum('thickness', $event, { min: 0.1, max: 10 })" @blur="resync($event, num(el, 'thickness', 0.3))" />
        </div>
        <div v-if="kind === 'rect'" class="field ei-check-field">
          <label class="check"><input type="checkbox" :checked="!!el.fill" @change="set({ fill: $event.target.checked })" /> Filled</label>
        </div>
      </template>
    </div>
    <p v-if="kind === 'line'" class="small muted mb0">A line with height 0 runs across, with width 0 down.</p>

    <div class="btn-row ei-actions">
      <button class="btn small" type="button" data-testid="inspector-duplicate" @click="emit('duplicate')"><Icon name="content-copy" size="sm" /> Duplicate</button>
      <button class="btn small" type="button" :disabled="index >= count - 1" title="Draw it over the elements after it" @click="emit('forward')"><Icon name="arrow-up" size="sm" /> Forward</button>
      <button class="btn small" type="button" :disabled="index <= 0" title="Draw it under the elements before it" @click="emit('back')"><Icon name="arrow-down" size="sm" /> Back</button>
      <span class="spacer"></span>
      <button class="btn small danger" type="button" data-testid="inspector-delete" @click="emit('remove')"><Icon name="delete" size="sm" /> Delete</button>
    </div>
  </div>
</template>

<style scoped>
.ei { min-width: 0; }
.ei-head { display: flex; align-items: center; gap: 0.4rem; margin-bottom: 0.6rem; min-width: 0; }
.ei-icon { color: var(--accent); }
.ei-title { margin: 0; font-size: 1rem; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.ei-notes { list-style: none; margin: 0 0 0.75rem; padding: 0; display: flex; flex-direction: column; gap: 0.3rem; }
.ei-notes li { display: flex; gap: 0.35rem; align-items: flex-start; font-size: 0.85rem; padding: 0.35rem 0.5rem; border-radius: var(--radius-sm); }
.ei-notes li.error { background: var(--danger-soft); color: var(--danger); }
.ei-notes li.warn { background: var(--warning-soft); color: var(--warning); }
.ei-notes li.info { background: var(--bg-sunken); color: var(--text-muted); }
.ei-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 0.75rem; }
.ei-wide { grid-column: 1 / -1; }
.ei-check-field { justify-content: flex-end; }
.ei-check-field .check { min-height: 40px; }
.ei-stepper { display: flex; gap: 0.3rem; align-items: center; flex-wrap: wrap; }
.ei-stepper input[type="number"] { width: 4.6rem; min-width: 0; text-align: center; }
.ei-stepper .btn { flex-shrink: 0; min-height: 40px; min-width: 40px; }
.ei-bold { margin-left: 0.6rem; min-height: 40px; }
.ei-short { max-width: 8rem; }
.ei-pills { align-self: flex-start; max-width: 100%; flex-wrap: wrap; }
.ei-pills button { min-height: 38px; padding: 0.35rem 0.6rem; }
.ei-raw { align-self: flex-start; padding-left: 0.3rem; padding-right: 0.3rem; }
.ei-geo .check { margin-top: 0.15rem; }
.ei-actions { margin-top: 0.4rem; }
</style>
