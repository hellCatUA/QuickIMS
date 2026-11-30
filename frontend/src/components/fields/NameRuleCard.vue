<script setup>
// Administration → Item types → (a type) → "Auto-name" (design F1 (1)): the type's automatic name, set with buttons.
// Off · On; quick setups (Manufacturer + model, Serial number, Prefix + serial number…); the name parts as chips
// (TemplateComposer, use "name"); a preview with sample values or a real item of this type; "Test with a scan", which
// reads a scanned device label with the scan rules and previews the name with its values; notes that say what the
// rule does when a part is empty. The draft of the type (unsaved changes included) is what it previews: its name,
// category, default status and fields.
//
//   <NameRuleCard v-model="edit.name_template" v-model:naming="edit.naming" :type="edit" :error="errors.name_template"
//                 @scan-into="({ key, value }) => …" />
// While it is shown it takes the scan bus (allowRepeat, with the burst join), so a scan from the COM scanner lands in
// its test box instead of opening the scan page. A scan while another scan field ([data-scan-key]) has focus is
// handed to the parent as scan-into {key, value, source}.
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import ScanField from '@/components/ScanField.vue'
import FieldPicker from './FieldPicker.vue'
import PopSheet from './PopSheet.vue'
import TemplateComposer from './TemplateComposer.vue'
import { get } from '@/lib/api'
import { describe, SAMPLES } from '@/lib/fields/catalog'
import { itemContext, storeLookups } from '@/lib/fields/context'
import { askedKeys, BRACES_MESSAGE, defaultQuestion, MAX_QUESTION, nameFromContext, sampleNameContext, withoutBraces } from '@/lib/fields/naming'
import { parse, refsOf, serialize } from '@/lib/fields/template'
import { materialize } from '@/lib/scan/materialize'
import { applyRules, prepareScan } from '@/lib/scan/rules'
import { joinBursts } from '@/lib/scanner/burst'
import { onScan } from '@/lib/scanner/bus'
import { itemFields, store } from '@/lib/store'
import { feedback, toastError } from '@/lib/ui'

const template = defineModel({ type: String, default: '' })
const naming = defineModel('naming', { type: Object, default: () => ({ inputs: [] }) })
const props = defineProps({
  // the type being edited, unsaved changes included: {id, name, category_id, default_status_id, fields}
  type: { type: Object, required: true },
  // the server's message when it refused the rule (422 "Invalid automatic name")
  error: { type: String, default: '' },
})
const emit = defineEmits(['scan-into'])

const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
// a category id no category has: the draft has no category (sampleNameContext() would fall back to the stored type's)
const NO_CATEGORY = -1
const MAKER_MODEL = '{{f.manufacturer}} {{f.model}}'
const root = ref(null)

const typeId = computed(() => props.type?.id ?? null)
const typeName = computed(() => String(props.type?.name || '').trim())
const hasText = (t) => !!String(t || '').trim()
// On while the type has a rule; it stays on while the parts are being edited, even when they are all removed
// (Save then stores no rule), so the editor does not vanish under the person's hands
const on = ref(hasText(template.value))
watch(template, (t) => {
  if (hasText(t)) on.value = true
})
const inputs = computed({
  get: () => naming.value?.inputs || [],
  set: (list) => (naming.value = { ...(naming.value || {}), inputs: list }),
})

/** The draft's effective fields: its category's (and their parents') fields, then its own, by key. */
const fields = computed(() => {
  const byKey = new Map()
  for (const f of itemFields(null, props.type?.category_id ?? null)) if (f?.key) byKey.set(f.key, f)
  for (const f of props.type?.fields || []) if (f?.key) byKey.set(f.key, f)
  return [...byKey.values()]
})
const fieldsChanged = computed(() => {
  const saved = typeId.value === null ? [] : store.itemTypes.find((t) => t.id === typeId.value)?.fields || []
  const keys = (list) => list.map((f) => `${f.key}:${f.type}:${!!f.lookup}`).join('|')
  return keys(saved) !== keys(props.type?.fields || [])
})

const part = (path, extra = {}) => ({ kind: 'field', path, or: null, case: '', required: false, before: '', after: '', raw: '', custom: false, ...extra })
/**
 * The serial number part of the quick setups (<sn>): the first code field with "Find by scanning" as ident.<key>
 * (seeded Device: ident.serial); else the first code field as f.<key> with "If empty, use" Serial number; else
 * ident.serial. Always Required, so an item without a serial number is named after its type.
 */
const snPart = computed(() => {
  const codes = fields.value.filter((f) => f.type === 'code' && f.key)
  const look = codes.find((f) => f.lookup && KIND_RE.test(f.key))
  if (look) return part(`ident.${look.key}`, { required: true })
  if (codes.length) return part(`f.${codes[0].key}`, { or: { path: 'ident.serial' }, required: true })
  return part('ident.serial', { required: true })
})

// ---- labels -----------------------------------------------------------------------------------------------------
function labelOf(path) {
  const p = String(path || '')
  if (p.startsWith('input.')) {
    const key = p.slice('input.'.length)
    return inputs.value.find((i) => i.key === key)?.label || defaultQuestion(key)
  }
  const m = /^(f|ident|ident_new)\.(.+)$/.exec(p)
  const own = m ? fields.value.find((f) => f.key === m[2]) : null
  if (own) return own.label || own.key
  return describe(p, { target: 'item', typeId: typeId.value })?.label || p
}
// "Serial number" -> "serial number" inside a sentence; "MAC address" and "IMEI" keep their capitals
const inSentence = (label) => (/^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label)

// ---- Off · On and the quick setups -----------------------------------------------------------------------------------
let parked = null // the rule while Off, so On brings it back before Save
function setRule(t, asked = []) {
  template.value = t
  inputs.value = asked
  parked = null
}
const hasMakerModel = computed(() => ['manufacturer', 'model'].every((k) => fields.value.some((f) => f.key === k)))
const quickMakerModel = () => setRule(MAKER_MODEL)
const quickSerial = () => setRule(serialize([snPart.value]))

// Off asks first, in a sheet of its own: the app's confirm dialog would open under the type editor (it is not
// teleported, the editor is), and it has no Escape of its own.
const offAsk = ref(false)
function turnOff() {
  if (!on.value) return
  if (hasText(template.value)) offAsk.value = true
  else confirmOff()
}
function confirmOff() {
  if (hasText(template.value)) parked = { template: template.value, inputs: [...inputs.value] }
  template.value = ''
  inputs.value = []
  on.value = false
  offAsk.value = false
}
function turnOn() {
  if (on.value) return
  on.value = true
  if (hasText(template.value)) return
  if (parked?.template) setRule(parked.template, parked.inputs)
  else if (hasMakerModel.value) quickMakerModel()
  else quickSerial()
}

// ---- preview: sample values or an item, and a tested scan over them -------------------------------------------------
const previewWith = ref('sample') // sample | item
const previewItem = ref(null) // {id, name, code, ctx}
const sampleInput = computed(() => Object.fromEntries(askedKeys(template.value).map((k) => [k, SAMPLES.input])))
const defaultStatus = computed(() => props.type?.default_status_id ?? (store.statuses.find((s) => s.is_default) || store.statuses[0])?.id ?? null)
const draftType = computed(() => ({ _: typeName.value, name: typeName.value }))
const sampleCtx = computed(() => sampleNameContext(typeId.value, {
  categoryId: props.type?.category_id ?? NO_CATEGORY,
  fields: fields.value,
  typeName: typeName.value,
  statusId: defaultStatus.value,
  input: sampleInput.value,
}))

const tested = ref(null) // {text, line, attributes, identifiers}
const testValue = ref('')
function withScan(base, t) {
  if (!t) return base
  const ctx = { ...base, f: { ...base.f }, ident: { ...base.ident }, ident_new: { ...base.ident_new } }
  for (const [k, v] of Object.entries(t.attributes)) {
    ctx.f[k] = String(v)
    const f = fields.value.find((x) => x.key === k)
    if (f?.lookup && KIND_RE.test(k)) {
      ctx.ident[k] = String(v)
      ctx.ident_new[k] = String(v)
    }
  }
  const first = new Set()
  for (const { kind, value } of t.identifiers) {
    if (!first.has(kind)) ctx.ident[kind] = value
    first.add(kind)
    ctx.ident_new[kind] = value
  }
  return ctx
}
const context = computed(() => withScan(previewWith.value === 'item' && previewItem.value ? previewItem.value.ctx : sampleCtx.value, tested.value))

/** Test with a scan: the scan rules read it (as Receive and the item form will); a scan no rule fits is the serial number. */
function testScan(raw) {
  const p = prepareScan(raw)
  if (!p.text) return
  testValue.value = p.text
  const hit = applyRules(p, store.scanRules, { typeId: typeId.value, fields: fields.value })
  let values
  let line
  if (hit) {
    values = hit.values
    const got = Object.entries(values).filter(([ref]) => ref !== 'ignore').map(([ref, v]) => `${labelOf(ref)} = ${v}`)
    line = `Rule “${hit.rule.name}”: ${got.length ? got.join(' · ') : 'nothing is saved'}`
  } else {
    const sn = snPart.value.path
    values = { [sn]: p.text }
    line = `No rule fits – used as the ${inSentence(labelOf(sn))}.`
  }
  tested.value = { text: p.text, line, ...materialize(values, fields.value) }
  feedback.ok()
}
watch(testValue, (v) => {
  if (!String(v || '').trim()) tested.value = null
})

// the bus: COM scans (and keyboard-mode scans with nothing focused) land in the test box
let off = null
let joiner = null
function onBusScan({ value, source = 'manual' }) {
  const key = document.activeElement?.closest?.('[data-scan-key]')?.dataset?.scanKey
  if (key && key !== 'name-test' && !root.value?.contains(document.activeElement)) {
    emit('scan-into', { key, value: prepareScan(value).text, source })
    return
  }
  if (!on.value) return feedback.warn() // nothing to test while Off; the scan does not leave the editor either
  testScan(value)
}
onMounted(() => {
  joiner = joinBursts(onBusScan, { typeId: () => typeId.value })
  off = onScan(joiner, { allowRepeat: true })
})
onBeforeUnmount(() => {
  off?.()
  joiner?.cancel()
})

// ---- An item… -----------------------------------------------------------------------------------------------------------
const search = reactive({ open: false, q: '', results: [], loading: false, error: '' })
let searchTimer = null
let searchSeq = 0
async function runSearch() {
  const seq = ++searchSeq
  search.loading = true
  search.error = ''
  try {
    const res = await get('/api/items', { type_id: typeId.value, q: search.q.trim() || undefined, per_page: 20 })
    if (seq === searchSeq) search.results = res.items || []
  } catch (e) {
    if (seq === searchSeq) search.error = e.offline ? 'Searching needs a connection.' : e.message
  } finally {
    if (seq === searchSeq) search.loading = false
  }
}
watch(() => search.q, () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(runSearch, 250)
})
function openSearch() {
  if (typeId.value === null) return
  Object.assign(search, { open: true, q: '', results: [], error: '' })
  runSearch()
}
async function pickItem(it) {
  try {
    const d = await get(`/api/items/${it.id}`)
    const identifiers = [...(d.identifiers || [])].sort((a, b) => a.id - b.id).map((i) => ({ kind: i.kind, value: i.value }))
    const ctx = itemContext({
      id: d.id, code: d.code, name: '', quantity: d.quantity, unit: d.unit, assignee: d.assignee?.name || '', notes: d.notes || '',
      created: d.created_at, typeId: d.type?.id ?? null, categoryId: d.category?.id ?? null, statusId: d.status?.id ?? null,
      location: d.location ? { name: d.location.name, path: d.location.path, code: d.location.code } : null,
      attributes: d.attributes || {}, identifiers, input: d.name_input || {},
    }, storeLookups(), { org: '' })
    previewItem.value = { id: d.id, name: d.name, code: d.code, ctx: { ...ctx, type: draftType.value } }
    previewWith.value = 'item'
    search.open = false
  } catch (e) {
    toastError(e)
  }
}
function previewSamples() {
  previewWith.value = 'sample'
  previewItem.value = null
}

// ---- Prefix + serial number… ---------------------------------------------------------------------------------------------
const px = reactive({ open: false, kind: 'short', path: '', text: '', question: '', sep: '-', sn: null, refused: '' })
function openPrefix() {
  Object.assign(px, { open: true, kind: 'short', path: '', text: '', question: defaultQuestion('prefix'), sep: '-', sn: { ...snPart.value }, refused: '' })
}
function pxText(name, e, max) {
  const el = e.target
  const r = withoutBraces(el.value.slice(0, max), el.selectionStart)
  if (r.refused) {
    el.value = r.text
    el.setSelectionRange?.(r.caret, r.caret)
  }
  px.refused = r.refused ? name : px.refused === name ? '' : px.refused
  px[name] = r.text
}
const pxTemplate = computed(() => {
  const sn = serialize([px.sn || snPart.value])
  const prefix = (path) => serialize([part(path, { after: px.sep })])
  if (px.kind === 'short') return prefix('category.short') + sn
  if (px.kind === 'name') return prefix('category.name') + sn
  if (px.kind === 'field') return (px.path ? prefix(px.path) : '') + sn
  if (px.kind === 'text') return px.text + px.sep + sn
  return prefix('input.prefix') + sn
})
const pxReady = computed(() => (px.kind !== 'field' || !!px.path) && (px.kind !== 'text' || !!px.text.trim()))
const pxExample = computed(() => {
  const ctx = context.value
  const sample = { ...ctx, input: { ...(ctx.input || {}), prefix: ctx.input?.prefix || SAMPLES.input } }
  return nameFromContext(pxTemplate.value, sample, typeName.value).name
})
function usePrefix() {
  if (!pxReady.value) return
  setRule(pxTemplate.value, px.kind === 'ask' ? [{ key: 'prefix', label: px.question.trim().slice(0, MAX_QUESTION) || defaultQuestion('prefix') }] : [])
  px.open = false
}

// ---- notes ---------------------------------------------------------------------------------------------------------------
const notes = computed(() => {
  if (!on.value || !hasText(template.value)) return []
  const t = template.value
  const refs = refsOf(t)
  const ctx = context.value
  const out = []
  if (refs.includes('category.short') && !ctx.category?.short) {
    out.push(ctx.category?.name
      ? `Category “${ctx.category.name}” has no short name, so this part is left out. Set one under Categories.`
      : 'Without a category there is no short name, so this part is left out.')
  }
  if (refs.includes('code') || refs.includes('qr')) out.push('Uses the QuickIMS code, which is known only after saving.')
  const seen = new Set()
  for (const p of parse(t)) {
    if (p.kind !== 'field' || !(p.required || (p.custom && /\|\s*required\b/.test(p.raw)))) continue
    const label = labelOf(p.path)
    if (seen.has(label)) continue
    seen.add(label)
    out.push(`If the ${inSentence(label)} is empty, the name is “${typeName.value || 'the type name'}”.`)
  }
  return out
})

// the type editor opened from an item's ⚙ or "Set it up" scrolls here and marks the card for a moment
const flash = ref(false)
function highlight() {
  root.value?.scrollIntoView?.({ block: 'start' })
  flash.value = true
  setTimeout(() => (flash.value = false), 1800)
}
defineExpose({ el: root, highlight })
</script>

<template>
  <fieldset ref="root" class="nrc" :class="{ flash }" data-testid="name-rule-card">
    <legend>Auto-name</legend>
    <div class="nrc-head">
      <div class="pill-toggle" role="group" aria-label="Automatic name">
        <button type="button" :class="{ on: !on }" :aria-pressed="!on" data-testid="name-rule-off" @click="turnOff">Off</button>
        <button type="button" :class="{ on }" :aria-pressed="on" data-testid="name-rule-on" @click="turnOn">On</button>
      </div>
      <p class="small muted mb0 nrc-help">Used when an item is saved without a name, and by the Auto-name button.</p>
    </div>
    <p v-if="!on" class="small mb0 nrc-off">New items saved without a name are called “{{ typeName || 'the type name' }}”.</p>

    <div class="nrc-quick">
      <span class="small muted nrc-quick-label">Quick setup:</span>
      <button v-if="hasMakerModel" class="btn small" type="button" data-testid="quick-maker-model" @click="quickMakerModel">Manufacturer + model</button>
      <button class="btn small" type="button" data-testid="quick-serial" @click="quickSerial">Serial number</button>
      <button class="btn small" type="button" data-testid="quick-prefix" @click="openPrefix">Prefix + serial number…</button>
    </div>

    <template v-if="on">
      <TemplateComposer
        v-model="template"
        v-model:inputs="inputs"
        use="name"
        :type-id="typeId"
        :category-id="type.category_id ?? null"
        :context="context"
      />
      <p v-if="error" class="error small nrc-error" data-testid="name-rule-error">{{ error }}</p>
      <ul v-if="notes.length" class="nrc-notes small muted" data-testid="name-rule-notes">
        <li v-for="n in notes" :key="n">{{ n }}</li>
      </ul>
      <p v-if="fieldsChanged" class="tiny muted nrc-unsaved">Fields added in this editor can be chosen here once the type is saved.</p>

      <div class="nrc-with">
        <span class="small muted">Preview with</span>
        <div class="pill-toggle" role="group" aria-label="Preview with">
          <button type="button" :class="{ on: previewWith === 'sample' }" @click="previewSamples">Sample values</button>
          <button type="button" :class="{ on: previewWith === 'item' }" :disabled="typeId === null" :title="typeId === null ? 'Save the type first' : ''" data-testid="name-preview-item" @click="openSearch">An item…</button>
        </div>
        <span v-if="previewWith === 'item' && previewItem" class="chip nrc-chip">
          Preview: {{ previewItem.name }} <span class="code-tag">{{ previewItem.code }}</span>
          <button class="btn ghost icon-only small" type="button" title="Back to sample values" @click="previewSamples"><Icon name="close" size="sm" /></button>
        </span>
      </div>

      <div class="field nrc-test" data-scan-key="name-test">
        <label for="nrc-test">Test with a scan</label>
        <ScanField id="nrc-test" v-model="testValue" code-mode clearable placeholder="Scan a device label" @scan="(v) => testScan(v)" @enter="testScan(testValue)" />
        <span v-if="tested" class="help" data-testid="name-test-result">{{ tested.line }}</span>
      </div>
    </template>

    <PopSheet v-if="px.open" title="Prefix + serial number" :width="460" testid="prefix-setup" @close="px.open = false">
      <div class="nrc-radios" role="radiogroup" aria-label="Prefix">
        <label class="check nrc-radio">
          <input v-model="px.kind" type="radio" value="short" />
          <span>The category's short name <span class="help nrc-radio-help">e.g. AP – set under Categories</span></span>
        </label>
        <label class="check nrc-radio"><input v-model="px.kind" type="radio" value="name" /> <span>The category's name</span></label>
        <label class="check nrc-radio"><input v-model="px.kind" type="radio" value="field" /> <span>A field</span></label>
        <div v-if="px.kind === 'field'" class="nrc-sub">
          <FieldPicker v-model="px.path" use="name" :type-id="typeId" :category-id="type.category_id ?? null" :context="context" />
        </div>
        <label class="check nrc-radio"><input v-model="px.kind" type="radio" value="text" /> <span>This text</span></label>
        <div v-if="px.kind === 'text'" class="nrc-sub">
          <input :value="px.text" maxlength="32" placeholder="e.g. WH1" aria-label="Prefix text" data-testid="prefix-text" @input="pxText('text', $event, 32)" />
          <span v-if="px.refused === 'text'" class="error small">{{ BRACES_MESSAGE }}</span>
        </div>
        <label class="check nrc-radio"><input v-model="px.kind" type="radio" value="ask" /> <span>Ask when scanning</span></label>
        <div v-if="px.kind === 'ask'" class="field nrc-sub">
          <label for="px-question">Question</label>
          <input id="px-question" v-model="px.question" :maxlength="MAX_QUESTION" placeholder="Name prefix" />
        </div>
      </div>
      <div class="field">
        <label for="px-sep">Between prefix and serial number</label>
        <input id="px-sep" :value="px.sep" class="mono nrc-sep" maxlength="8" @input="pxText('sep', $event, 8)" />
        <span v-if="px.refused === 'sep'" class="error">{{ BRACES_MESSAGE }}</span>
      </div>
      <div class="field">
        <label>Serial number from</label>
        <FieldPicker :model-value="px.sn?.path || ''" use="name" :type-id="typeId" :category-id="type.category_id ?? null" :context="context" @update:model-value="(p) => p && (px.sn = part(p, { required: true }))" />
      </div>
      <p class="nrc-example mb0" data-testid="prefix-example">Example: <strong class="mono">{{ pxExample }}</strong></p>
      <template #foot>
        <span class="spacer"></span>
        <button class="btn" type="button" @click="px.open = false">Cancel</button>
        <button class="btn primary" type="button" :disabled="!pxReady" data-testid="prefix-use" @click="usePrefix">Use this</button>
      </template>
    </PopSheet>

    <PopSheet v-if="offAsk" :title="`Turn off automatic names for ${typeName || 'this type'}?`" :width="420" testid="name-rule-off-confirm" @close="offAsk = false">
      <p class="mb0">New items saved without a name will be called “{{ typeName || 'the type name' }}”.</p>
      <template #foot>
        <span class="spacer"></span>
        <button class="btn" type="button" @click="offAsk = false">Cancel</button>
        <button class="btn primary" type="button" data-testid="name-rule-off-yes" @click="confirmOff">Turn off</button>
      </template>
    </PopSheet>

    <PopSheet v-if="search.open" title="Preview with an item" :width="440" testid="name-item-search" @close="search.open = false">
      <input v-model="search.q" type="search" placeholder="Search name, code, serial…" aria-label="Search items" data-autofocus />
      <p v-if="search.error" class="error small">{{ search.error }}</p>
      <div class="nrc-results">
        <button v-for="it in search.results" :key="it.id" class="list-item clickable nrc-result" type="button" @click="pickItem(it)">
          <span class="grow"><span class="title">{{ it.name }}</span><span class="sub"><span class="code-tag">{{ it.code }}</span></span></span>
        </button>
        <p v-if="!search.loading && !search.results.length && !search.error" class="small muted nrc-none">No items of this type{{ search.q.trim() ? ' match' : ' yet' }}.</p>
      </div>
    </PopSheet>
  </fieldset>
</template>

<style scoped>
.nrc { min-width: 0; scroll-margin-top: 0.5rem; transition: border-color 0.3s, box-shadow 0.3s; }
.nrc.flash { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.nrc-head { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.nrc-head .pill-toggle button { min-width: 3.4rem; min-height: 40px; }
.nrc-help { flex: 1 1 220px; min-width: 0; }
.nrc-off { margin-top: 0.5rem; }
.nrc-quick { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin: 0.75rem 0; }
.nrc-quick-label { margin-right: 0.15rem; }
.nrc-error { margin: 0.4rem 0 0; overflow-wrap: anywhere; }
.nrc-notes { margin: 0.45rem 0 0; padding-left: 1.1rem; }
.nrc-notes li { margin: 0.15rem 0; }
.nrc-unsaved { margin: 0.35rem 0 0; }
.nrc-with { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin: 0.8rem 0 0.6rem; }
.nrc-with .pill-toggle button { min-height: 38px; }
.nrc-with .pill-toggle button:disabled { opacity: 0.55; cursor: not-allowed; }
.nrc-chip { gap: 0.35rem; max-width: 100%; overflow: hidden; }
.nrc-test { margin-bottom: 0; }
.nrc-test .help { overflow-wrap: anywhere; }
.nrc-radios { display: flex; flex-direction: column; gap: 0.15rem; margin-bottom: 0.75rem; }
.nrc-radio { display: flex; align-items: flex-start; min-height: 40px; padding: 0.35rem 0; }
.nrc-radio input { margin-top: 3px; flex-shrink: 0; }
.nrc-radio-help { display: block; font-weight: 400; font-size: 0.8rem; color: var(--text-muted); }
.nrc-sub { margin: 0 0 0.4rem 1.7rem; display: flex; flex-direction: column; gap: 0.3rem; }
.nrc-sep { max-width: 8rem; }
.nrc-example { overflow-wrap: anywhere; }
.nrc-results { margin-top: 0.6rem; max-height: 50vh; overflow-y: auto; }
.nrc-result { width: 100%; border: 0; background: none; text-align: left; font: inherit; color: inherit; min-height: 48px; }
.nrc-none { padding: 0.5rem 0; }
</style>
