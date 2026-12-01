<script setup>
// The scan rule editor (design F3a): a dialog (a full-height sheet on phones), "New rule" / "Rule: <name>". Scan a sample
// label: "Found in the sample" lists where its values are (the whole scan, text after a label, GS1 elements, named
// values, parts, lines) and a tap on one tells the selected value card "Where it is". Each value card: Save into (a field
// picker over the types' fields and codes, or Ignore), Where it is, It must look like, Clean up, Required, and a live line
// with what the sample gives. Use for all item types or some. Closing with unsaved changes asks first (in a sheet over
// this dialog: the app's confirm dialog would open under it). While it is open the page sends scans here (takeScan()).
import { computed, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import ScanField from '@/components/ScanField.vue'
import FieldPicker from '@/components/fields/FieldPicker.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { post, put } from '@/lib/api'
import { GS1_LABELS, describe } from '@/lib/fields/catalog'
import { prepareScan, sampleSources, showControls, testRule } from '@/lib/scan/rules'
import { store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const props = defineProps({
  rule: { type: Object, default: null }, // the rule to edit ({id?, name, enabled, type_ids, outputs}); null: a new one
  sample: { type: String, default: '' }, // a sample scan to start with (Learn from a device label → Change…)
})
const emit = defineEmits(['close', 'saved'])

const MAX_VALUES = 10
const MAX_TEXTS = 5
const blankOutput = (ref = 'ident.serial') => ({
  ref,
  from: { kind: 'all', texts: [], stop: 'end', ai: '', key: '', index: 1, sep: 'auto', pattern: '', case: false },
  check: { kind: 'any', text: '', min: 0, max: 0 },
  clean: { nospace: true, upper: false, nosep: false, mac: '' },
  optional: false,
})
function fill(o) {
  const b = blankOutput()
  const src = o && typeof o === 'object' ? o : {}
  return {
    ref: typeof src.ref === 'string' && src.ref ? src.ref : b.ref,
    from: { ...b.from, ...(src.from || {}), texts: Array.isArray(src.from?.texts) ? [...src.from.texts] : [] },
    check: { ...b.check, ...(src.check || {}) },
    clean: { ...b.clean, ...(src.clean || {}) },
    optional: !!src.optional,
  }
}
const draft = reactive({
  name: props.rule?.name || '',
  enabled: props.rule ? props.rule.enabled !== false : true,
  type_ids: Array.isArray(props.rule?.type_ids) ? [...props.rule.type_ids] : [],
  outputs: (props.rule?.outputs?.length ? props.rule.outputs : [blankOutput()]).map(fill),
})
const editing = computed(() => !!props.rule?.id)
const sample = ref(props.sample || '')
const selected = ref(0)
const nameTouched = ref(!!props.rule?.name)
const errors = ref({})
const asking = ref(false)
const saving = ref(false)
const allTypes = ref(!draft.type_ids.length)

const snapshot = () => JSON.stringify({ name: draft.name.trim(), enabled: draft.enabled, type_ids: allTypes.value ? [] : [...draft.type_ids].sort(), outputs: draft.outputs })

// ---- the sample ------------------------------------------------------------------------------------------------
const prepared = computed(() => (sample.value ? prepareScan(sample.value) : null))
const found = computed(() => (prepared.value ? sampleSources(prepared.value) : []))
// eslint-disable-next-line no-control-regex
const hasControls = computed(() => !!prepared.value && /[\x00-\x1f\x7f]/.test(prepared.value.raw))
const result = computed(() => (prepared.value ? testRule({ outputs: draft.outputs }, prepared.value) : null))
function useSource(src) {
  const o = draft.outputs[selected.value] || draft.outputs[0]
  o.from = { ...o.from, ...JSON.parse(JSON.stringify(src.from)) }
  suggestName()
}
function takeScan(value) {
  sample.value = String(value ?? '')
}
defineExpose({ takeScan })

// ---- the name: suggested from the first value ("Serial number after S/N") until someone types one ----------------
const WHERE = {
  all: () => 'from the whole scan',
  after: (f) => `after ${(f.texts || []).filter(Boolean)[0] || '…'}`,
  gs1: (f) => `from GS1 ${f.ai || '…'}`,
  key: (f) => `from ${f.key || '…'}`,
  part: (f) => `from part ${Math.abs(Number(f.index) || 1)}${Number(f.index) < 0 ? ' from the end' : ''}`,
  regex: () => 'by pattern',
}
const refName = (ref) => (ref === 'ignore' ? 'Ignore' : describe(ref, { target: 'item' })?.label || ref)
function suggestName() {
  if (nameTouched.value) return
  const o = draft.outputs[0]
  draft.name = o ? `${refName(o.ref)} ${(WHERE[o.from.kind] || WHERE.all)(o.from)}`.slice(0, 150) : ''
}
if (!draft.name) suggestName()
const initial = snapshot() // (after the suggested name: opening and closing without a change never asks)
const dirty = computed(() => snapshot() !== initial)
function onName(v) {
  draft.name = v
  nameTouched.value = true
}

// ---- value cards -------------------------------------------------------------------------------------------------
const KINDS = [['all', 'Whole scan'], ['after', 'Text after'], ['gs1', 'GS1 element'], ['key', 'Named value'], ['part', 'Part']]
const CHECKS = [['any', 'Anything'], ['mac', 'MAC address'], ['digits', 'Digits'], ['alnum', 'Letters and digits'], ['prefix', 'Starts with']]
const SEPS = [['auto', 'Automatic'], ['newline', 'New line'], [';', ';'], [',', ','], ['|', '|'], ['tab', 'Tab'], ['space', 'Space'], ['/', '/']]
const MAC_FORMATS = [['', 'As scanned'], ['colon', 'AA:BB:CC:DD:EE:FF'], ['plain', 'AABBCCDDEEFF'], ['dot', 'aabb.ccdd.eeff']]
const moreOpen = reactive({})

function setKind(o, kind) {
  o.from.kind = kind
  if (kind === 'after' && !o.from.texts.length) o.from.texts = ['']
  if (kind === 'gs1' && !o.from.ai) o.from.ai = '21'
  suggestName()
}
function addValue() {
  if (draft.outputs.length >= MAX_VALUES) return
  draft.outputs.push(blankOutput('ignore'))
  selected.value = draft.outputs.length - 1
}
function removeValue(i) {
  draft.outputs.splice(i, 1)
  selected.value = Math.min(selected.value, draft.outputs.length - 1)
  suggestName()
}
const isMac = (o) => o.ref === 'ident.mac' || o.check.kind === 'mac' || /mac/i.test(o.ref)
const partFromEnd = (o) => Number(o.from.index) < 0
function setPartNumber(o, n) {
  const v = Math.min(20, Math.max(1, Math.round(Number(n)) || 1))
  o.from.index = partFromEnd(o) ? -v : v
  suggestName()
}
function setPartEnd(o, end) {
  const v = Math.abs(Number(o.from.index)) || 1
  o.from.index = end ? -v : v
}
const patternError = (o) => {
  if (o.from.kind !== 'regex' || !o.from.pattern) return ''
  if (o.from.pattern.length > 200) return 'A pattern can have at most 200 characters.'
  try {
    new RegExp(o.from.pattern) // eslint-disable-line no-new
    return ''
  } catch (e) {
    return `This pattern does not work: ${e.message}`
  }
}
function live(i) {
  const r = result.value?.results?.find((x) => x.index === i)
  if (!r) return ''
  if (r.ok) return `From the sample: ${r.value}`
  if (r.why === 'check') return `Found “${r.value}” – it does not look like that`
  return 'Not found in the sample'
}
const valueError = (i) => errors.value[`Value ${i + 1}`] || ''

// ---- use for: types ------------------------------------------------------------------------------------------------
function toggleType(id) {
  const i = draft.type_ids.indexOf(id)
  i >= 0 ? draft.type_ids.splice(i, 1) : draft.type_ids.push(id)
}

// ---- save and close ----------------------------------------------------------------------------------------------
function body() {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    type_ids: allTypes.value ? [] : [...draft.type_ids],
    outputs: draft.outputs.map((o) => ({
      ref: o.ref,
      from: { ...o.from, texts: (o.from.texts || []).map((t) => String(t).trim()).filter(Boolean), index: Number(o.from.index) || 1 },
      check: { ...o.check, min: Math.max(0, Number(o.check.min) || 0), max: Math.max(0, Number(o.check.max) || 0) },
      clean: { ...o.clean, mac: isMac(o) ? o.clean.mac : '' },
      optional: !!o.optional,
    })),
  }
}
async function save() {
  if (draft.outputs.some((o) => patternError(o))) return toast('Fix the pattern first', 'err')
  if (!allTypes.value && !draft.type_ids.length) return toast('Choose the item types, or All item types', 'err')
  saving.value = true
  errors.value = {}
  try {
    const out = editing.value ? await put(`/api/scan-rules/${props.rule.id}`, body()) : await post('/api/scan-rules', body())
    toast('Rule saved', 'ok')
    emit('saved', out)
  } catch (e) {
    if (e.fieldErrors) errors.value = e.fieldErrors
    toastError(e)
  } finally {
    saving.value = false
  }
}
function onClose() {
  if (asking.value) return // the question is open: a further close (Escape, backdrop) does not replace it
  if (dirty.value) asking.value = true
  else emit('close')
}
</script>

<template>
  <Modal wide :title="editing ? `Rule: ${rule.name}` : 'New rule'" @close="onClose">
    <div class="re" data-testid="rule-editor">
      <div class="field">
        <label for="re-name">Name</label>
        <input id="re-name" :value="draft.name" maxlength="150" data-testid="rule-name" @input="onName($event.target.value)" />
        <span v-if="errors.Name" class="error">{{ errors.Name }}</span>
      </div>

      <div class="field">
        <label for="re-sample">Scan a sample label (optional)</label>
        <ScanField id="re-sample" v-model="sample" code-mode placeholder="Scan a device label" data-testid="rule-sample" @scan="takeScan" />
        <span v-if="hasControls" class="help mono">{{ showControls(prepared.raw) }}</span>
      </div>
      <div v-if="found.length" class="re-found" data-testid="rule-found">
        <span class="small muted">Found in the sample:</span>
        <button v-for="src in found" :key="src.label" class="chip re-src" type="button" :title="src.value" @click="useSource(src)">{{ src.label }}</button>
      </div>

      <h3 class="re-h">Values from this scan</h3>
      <div
        v-for="(o, i) in draft.outputs"
        :key="i"
        class="re-card"
        :class="{ on: selected === i, bad: valueError(i) }"
        :data-testid="`rule-value-${i + 1}`"
        @focusin="selected = i"
        @click="selected = i"
      >
        <div class="re-card-head">
          <span class="strong">Value {{ i + 1 }}</span>
          <span class="spacer"></span>
          <button v-if="draft.outputs.length > 1" class="btn ghost small" type="button" @click.stop="removeValue(i)"><Icon name="delete" size="sm" /> Remove value</button>
        </div>
        <div class="field">
          <label>Save into</label>
          <FieldPicker v-model="o.ref" use="write" allow-ignore title="Save into" @pick="suggestName" />
        </div>

        <div class="field">
          <label>Where it is</label>
          <div class="re-pills">
            <button v-for="[k, l] in KINDS" :key="k" class="chip re-pill" :class="{ on: o.from.kind === k }" type="button" :data-kind="k" @click="setKind(o, k)">{{ l }}</button>
            <button class="chip re-pill" :class="{ on: o.from.kind === 'regex' }" type="button" data-kind="more" @click="moreOpen[i] = !moreOpen[i]">More…</button>
            <button v-if="moreOpen[i] || o.from.kind === 'regex'" class="chip re-pill" :class="{ on: o.from.kind === 'regex' }" type="button" data-kind="regex" @click="setKind(o, 'regex')">Pattern (advanced)</button>
          </div>
          <div v-if="o.from.kind === 'after'" class="re-sub">
            <div v-for="(t, ti) in o.from.texts" :key="ti" class="input-group">
              <input v-model="o.from.texts[ti]" maxlength="40" :placeholder="ti ? 'or another text' : 'e.g. S/N'" :aria-label="`Text before the value ${ti + 1}`" @input="suggestName" />
              <button v-if="o.from.texts.length > 1" class="btn ghost icon-only" type="button" title="Remove" @click="o.from.texts.splice(ti, 1)"><Icon name="close" size="sm" /></button>
            </div>
            <div class="row wrap">
              <button v-if="o.from.texts.length < MAX_TEXTS" class="btn ghost small" type="button" @click="o.from.texts.push('')"><Icon name="plus" size="sm" /> another</button>
              <label class="check small"><input type="checkbox" :checked="o.from.stop === 'space'" @change="o.from.stop = $event.target.checked ? 'space' : 'end'" /> Stop at the first space</label>
            </div>
          </div>
          <div v-else-if="o.from.kind === 'gs1'" class="re-sub">
            <select v-model="o.from.ai" aria-label="GS1 element" @change="suggestName"><option v-for="g in GS1_LABELS" :key="g.ai" :value="g.ai">{{ g.ai }} {{ g.label }}</option></select>
          </div>
          <div v-else-if="o.from.kind === 'key'" class="re-sub">
            <input v-model="o.from.key" maxlength="40" placeholder="e.g. SN" aria-label="Name of the value" @input="suggestName" />
          </div>
          <div v-else-if="o.from.kind === 'part'" class="re-sub re-part">
            <input type="number" min="1" max="20" :value="Math.abs(Number(o.from.index)) || 1" aria-label="Part number" @input="setPartNumber(o, $event.target.value)" />
            <select :value="partFromEnd(o) ? 'end' : 'start'" aria-label="Counted" @change="setPartEnd(o, $event.target.value === 'end')"><option value="start">from the start</option><option value="end">from the end</option></select>
            <select v-model="o.from.sep" aria-label="Separator"><option v-for="[v, l] in SEPS" :key="v" :value="v">{{ l }}</option></select>
          </div>
          <div v-else-if="o.from.kind === 'regex'" class="re-sub">
            <input v-model="o.from.pattern" class="mono" maxlength="200" placeholder="e.g. SN([A-Z0-9]+)" aria-label="Pattern" />
            <label class="check small"><input v-model="o.from.case" type="checkbox" /> Match case</label>
            <span v-if="patternError(o)" class="error">{{ patternError(o) }}</span>
          </div>
        </div>

        <div class="field">
          <label>It must look like</label>
          <div class="re-pills">
            <button v-for="[k, l] in CHECKS" :key="k" class="chip re-pill" :class="{ on: o.check.kind === k }" type="button" :data-check="k" @click="o.check.kind = k">{{ l }}</button>
          </div>
          <div class="re-sub re-len">
            <input v-if="o.check.kind === 'prefix'" v-model="o.check.text" maxlength="40" placeholder="e.g. FOC" aria-label="Starts with" />
            <label class="small">Length from <input v-model.number="o.check.min" type="number" min="0" max="255" class="re-num" /></label>
            <label class="small">to <input v-model.number="o.check.max" type="number" min="0" max="255" class="re-num" /></label>
          </div>
        </div>

        <div class="field">
          <label>Clean up</label>
          <div class="row wrap">
            <label class="check small"><input v-model="o.clean.nospace" type="checkbox" /> Remove spaces</label>
            <label class="check small"><input v-model="o.clean.upper" type="checkbox" /> UPPERCASE</label>
            <label class="check small"><input v-model="o.clean.nosep" type="checkbox" /> Remove - : .</label>
          </div>
          <div v-if="isMac(o)" class="re-sub">
            <label class="small">MAC format
              <select v-model="o.clean.mac"><option v-for="[v, l] in MAC_FORMATS" :key="v" :value="v">{{ l }}</option></select>
            </label>
          </div>
        </div>
        <label class="check small"><input type="checkbox" :checked="!o.optional" @change="o.optional = !$event.target.checked" /> Required <span class="muted">(off: the rule also fits without this value)</span></label>
        <p v-if="prepared" class="small re-live" :class="{ ok: result?.results?.find((x) => x.index === i)?.ok }" :data-testid="`rule-live-${i + 1}`">{{ live(i) }}</p>
        <p v-if="valueError(i)" class="small error mb0">{{ valueError(i) }}</p>
      </div>
      <button v-if="draft.outputs.length < MAX_VALUES" class="btn small" type="button" data-testid="rule-add-value" @click="addValue"><Icon name="plus" size="sm" /> Another value from the same scan</button>
      <p v-if="errors.Values" class="small error">{{ errors.Values }}</p>

      <h3 class="re-h">Use for</h3>
      <div class="row wrap">
        <label class="check"><input v-model="allTypes" type="radio" :value="true" name="re-types" /> All item types</label>
        <label class="check"><input v-model="allTypes" type="radio" :value="false" name="re-types" /> Only:</label>
      </div>
      <div v-if="!allTypes" class="row wrap re-types">
        <label v-for="t in store.itemTypes" :key="t.id" class="check small"><input type="checkbox" :checked="draft.type_ids.includes(t.id)" @change="toggleType(t.id)" /> {{ t.name }}</label>
      </div>
      <label class="check re-on"><input v-model="draft.enabled" type="checkbox" data-testid="rule-enabled" /> On</label>
    </div>
    <template #footer>
      <button class="btn" type="button" @click="onClose">Close</button>
      <button class="btn primary" type="button" :disabled="saving || !draft.name.trim()" data-testid="rule-save" @click="save">Save</button>
    </template>
    <PopSheet v-if="asking" title="Discard changes to this rule?" :width="360" testid="rule-discard" @close="asking = false">
      <p class="small mb0">The rule keeps what was saved last.</p>
      <template #foot>
        <span class="spacer"></span>
        <button class="btn" type="button" @click="asking = false">Keep editing</button>
        <button class="btn danger solid" type="button" data-testid="rule-discard-yes" @click="emit('close')">Discard</button>
      </template>
    </PopSheet>
  </Modal>
</template>

<style scoped>
.re { min-width: 0; }
.re-found { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; margin: -0.3rem 0 0.9rem; }
.re-src { border: 1px solid var(--border-strong); cursor: pointer; font: inherit; font-size: 0.82rem; font-weight: 600; min-height: 34px; padding: 0.2rem 0.65rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; color: var(--text); }
.re-src:hover { background: var(--bg-hover); }
.re-h { margin: 1rem 0 0.5rem; }
.re-card { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.75rem; margin-bottom: 0.75rem; min-width: 0; }
.re-card.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.re-card.bad { border-color: var(--danger); }
.re-card-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.5rem; }
.re-pills { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.re-pill { border: 1px solid var(--border-strong); cursor: pointer; font: inherit; font-size: 0.85rem; font-weight: 600; min-height: 36px; padding: 0.25rem 0.75rem; color: var(--text); }
.re-pill.on { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
.re-sub { display: flex; flex-direction: column; gap: 0.4rem; margin-top: 0.45rem; min-width: 0; }
.re-part { flex-direction: row; flex-wrap: wrap; }
.re-part > * { flex: 1 1 7rem; min-width: 0; }
.re-len { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.re-len > input { flex: 1 1 10rem; }
.re-num { width: 5rem; min-height: 36px; margin-left: 0.3rem; }
.re-live { margin: 0.5rem 0 0; color: var(--text-muted); overflow-wrap: anywhere; }
.re-live.ok { color: var(--success); font-weight: 600; }
.re-types { margin: 0.3rem 0 0.6rem; }
.re-on { margin-top: 0.5rem; }
</style>
