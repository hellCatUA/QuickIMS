<script setup>
// Receive: register new items, in one of two modes (design F2), chosen with the toggle at the top of the setup card and
// remembered for this workflow on this device:
// - One by one (here): setup - item type (pick, or scan the product's EAN), location, batch questions, the values the
//   type's automatic name asks; then a form per item: its pre-printed QuickIMS label (optional), serial, MAC etc., Save.
// - Quick scan (QuickReceive.vue): scan a whole parcel without touching the screen, review, confirm.
// One by one routes each scan (design F2 "One by one"): a focused scan field takes it; a location, product barcode,
// reserved pre-printed code or existing item is recognized (a parcel's tracking number or a part number is not an
// existing item); a scan rule fills its fields, never overwriting a filled one; a tracking number goes to its question;
// else the highlighted field - with known reserved codes a plain serial number skips the QuickIMS label. A value already
// in the form, or received in this run, is not used again (the double-scan sound). Stored values have no AIM id.
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import PrintDialog from '@/components/PrintDialog.vue'
import ScanField from '@/components/ScanField.vue'
import NameField from '@/components/fields/NameField.vue'
import NameInputs from '@/components/fields/NameInputs.vue'
import { get, net } from '@/lib/api'
import { normalizeCode, normalizeIdentifier } from '@/lib/codes'
import { IDENTITY_KINDS, KIND_LABELS } from '@/lib/fields/catalog'
import { askedInputs, cleanInputs, formIdentifiers, nameRequest, rememberInputs } from '@/lib/fields/naming'
import { lookupCode } from '@/lib/lookup'
import { codeIndex } from '@/lib/offline/codeindex'
import { printLabels, printsDirectly, toastPrintError } from '@/lib/printing'
import { modeKey, quickOffer, refShort, startMode, typeKey } from '@/lib/receive/batch'
import { identityOf, materialize } from '@/lib/scan/materialize'
import { applyRules, prepareScan } from '@/lib/scan/rules'
import { onScan } from '@/lib/scanner/bus'
import { joinBursts } from '@/lib/scanner/burst'
import { doubleScan, identityKey } from '@/lib/scanner/session'
import { devicePrinter, find, itemFields, store } from '@/lib/store'
import { readLocal, writeLocal } from '@/lib/storage'
import { detectTracking } from '@/lib/tracking'
import { feedback, toast } from '@/lib/ui'
import OpLog from './OpLog.vue'
import PromptFields from './PromptFields.vue'
import QuickReceive from './QuickReceive.vue'
import { applyPrompts, defaultsFor, missingRequired, useOpLog } from './common'

const props = defineProps({ wf: { type: Object, required: true } })
const route = useRoute()
const o = computed(() => props.wf.options)
const step = ref('setup')
const typeId = ref(null)
const location = ref(null)
const pickLoc = ref(false)
const batch = ref(defaultsFor(o.value.prompts.filter((p) => p.scope === 'batch')))
const nameInput = ref({}) // the values the type's automatic name asks (asked once per batch, never prefilled)
const form = reactive({ code: '', name: '', quantity: 1, attributes: {}, prompts: {}, extra: [] })
const autoName = ref(false) // (edit item only; a new item's name is linked or typed)
const errors = ref({})
const message = ref('')
const printFor = ref(null)
// the run's session (design F5): the identity values of the items saved in this run (until leaving the workflow)
const { rows, run, stateOf, counts, repeatOf } = useOpLog()

// ---- the mode: One by one or Quick scan ------------------------------------------------------------------------------
const offer = computed(() => quickOffer(props.wf))
const mode = ref(startMode(props.wf, readLocal(modeKey(props.wf.id))))
const quick = ref(null)
function setMode(m) {
  if (m === mode.value) return
  mode.value = m
  writeLocal(modeKey(props.wf.id), m)
}

const types = computed(() => store.itemTypes.filter((t) => !t.is_archived && (!o.value.item_type_ids.length || o.value.item_type_ids.includes(t.id))))
const type = computed(() => find.type(typeId.value))
const batchPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'batch'))
const itemPrompts = computed(() => o.value.prompts.filter((p) => p.scope === 'item'))
const allFields = computed(() => itemFields(typeId.value, null))
const fields = computed(() => {
  const all = allFields.value
  return o.value.type_fields === 'none' ? [] : o.value.type_fields === 'required' ? all.filter((f) => f.required) : all
})
const needLocation = computed(() => o.value.location.mode === 'ask')
const asked = computed(() => askedInputs(typeId.value))
const askedChip = computed(() => Object.values(cleanInputs(nameInput.value, { dropEmpty: true })).join(' · '))

const lastTypeKey = typeKey(props.wf.id)
onMounted(async () => {
  const remembered = Number(readLocal(lastTypeKey))
  typeId.value = types.value.find((t) => t.id === remembered)?.id || types.value[0]?.id || null
  if (o.value.location.mode === 'fixed' && o.value.location.location_id) {
    try {
      const l = await get(`/api/locations/${o.value.location.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      location.value = { id: o.value.location.location_id, name: 'Fixed location' }
    }
  }
  if (route.query.location_id) {
    try {
      const l = await get(`/api/locations/${route.query.location_id}`)
      location.value = { id: l.id, name: l.name, path: l.full_path }
    } catch {
      /* ignore */
    }
  }
})

// ---- scan slots ----------------------------------------------------------------------------------------------------
// The data-scan-key of the form's scan fields: 'code' (QuickIMS label), 'f:<key>' (custom fields, FieldInputs), 'p:<key>'
// (code questions, PromptFields), 'input.<key>' (asked name values, NameInputs).
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const hasValue = (v) => v !== null && v !== undefined && String(v).trim() !== ''
const fieldOf = (key) => allFields.value.find((f) => f.key === key)
const promptOf = (key) => o.value.prompts.find((p) => p.key === key)
const kindOfPrompt = (p) => (p.target === 'identifier' ? p.identifier_kind || 'tracking' : KIND_RE.test(p.key) ? p.key : 'other')

/** The code values of the form now: [{key, kind, value, label}] - a scan that repeats one of them is a double. */
function codeSlots() {
  const out = []
  if (hasValue(form.code)) out.push({ key: 'code', kind: 'code', value: String(form.code), label: 'QuickIMS label' })
  for (const f of fields.value) {
    if (f.type === 'code' && hasValue(form.attributes[f.key])) out.push({ key: `f:${f.key}`, kind: KIND_RE.test(f.key) ? f.key : 'other', value: String(form.attributes[f.key]), label: f.label || f.key })
  }
  for (const p of itemPrompts.value) {
    if (p.type === 'code' && hasValue(form.prompts[p.key])) out.push({ key: `p:${p.key}`, kind: kindOfPrompt(p), value: String(form.prompts[p.key]), label: p.label })
  }
  form.extra.forEach((x, i) => {
    if (hasValue(x.value)) out.push({ key: `x:${i}`, kind: x.kind || 'other', value: String(x.value), label: KIND_LABELS[x.kind] || 'Extra code' })
  })
  return out
}
const same = (kind, a, b) => (kind === 'code' ? normalizeCode(a) === normalizeCode(b) : normalizeIdentifier(String(a).trim(), kind) === normalizeIdentifier(String(b).trim(), kind))
/** The form's slot that holds this value already (compared as codes of that slot's kind), or null. */
function inForm(value, { except = '', slots = codeSlots() } = {}) {
  if (!hasValue(value)) return null
  return slots.find((s) => s.key !== except && same(s.kind, value, s.value)) || null
}
/** The identity kinds of this form: serial, MAC, IMEI, asset tag and the fields marked unique. */
const uniqueKinds = computed(() => allFields.value.filter((f) => f.unique && KIND_RE.test(f.key)).map((f) => f.key))
/** An item saved in this run that has this value as an identity value: {n, label} or null. */
function inRun(kind, value) {
  if (!hasValue(value) || !(IDENTITY_KINDS.includes(kind) || uniqueKinds.value.includes(kind))) return null
  const hit = repeatOf([identityKey(kind, String(value).trim())])
  if (!hit) return null
  const n = rows.value.length - rows.value.indexOf(hit.row)
  return { n, label: stateOf(hit.row).result?.item?.name || hit.row.label }
}
/** A value that may not be used again: in another field of the form, or received in this run. -> the message, or ''. */
function doubleOf(value, kind, { except = '', slots } = {}) {
  const slot = inForm(value, { except, slots })
  if (slot) return `Already scanned: ${slot.label} of this item`
  const saved = inRun(kind, value)
  return saved ? `Already received in this run: #${saved.n} ${saved.label}` : ''
}
function refuse(text, source) {
  doubleScan('receive', source, 'warn')
  message.value = text
}
function kindOfSlot(key) {
  if (key === 'code') return 'code'
  if (key.startsWith('f:')) return KIND_RE.test(key.slice(2)) ? key.slice(2) : 'other'
  if (key.startsWith('p:')) return promptOf(key.slice(2)) ? kindOfPrompt(promptOf(key.slice(2))) : 'other'
  return 'other'
}
function setSlot(key, value) {
  if (key === 'code') form.code = value
  else if (key.startsWith('f:')) form.attributes = { ...form.attributes, [key.slice(2)]: value }
  else if (key.startsWith('p:')) {
    const k = key.slice(2)
    if (promptOf(k)?.scope === 'item') form.prompts = { ...form.prompts, [k]: value }
    else batch.value = { ...batch.value, [k]: value }
  } else if (key.startsWith('input.')) nameInput.value = { ...nameInput.value, [key.slice('input.'.length)]: value }
  else form.extra.push({ kind: 'other', value })
}

// Which field receives the next scan (when no input has focus). With code mode "ask" and known reserved codes (online,
// or an offline index that has them) a plain serial number goes to the first empty code field: the QuickIMS label then
// takes only reserved pre-printed codes and codes with the type's prefix, or a scan when no code field is left.
const firstEmptyCode = computed(() => {
  const f = fields.value.find((x) => x.type === 'code' && !form.attributes[x.key])
  if (f) return `f:${f.key}`
  const p = itemPrompts.value.find((x) => x.type === 'code' && !form.prompts[x.key])
  return p ? `p:${p.key}` : ''
})
const armed = computed(() => {
  if (step.value === 'setup') {
    const p = batchPrompts.value.find((x) => x.type === 'code' && !batch.value[x.key])
    return p ? `p:${p.key}` : ''
  }
  if (o.value.code !== 'auto' && !form.code) {
    if (o.value.code === 'ask' && (net.online || codeIndex.reservedKnown) && firstEmptyCode.value) return firstEmptyCode.value
    return 'code'
  }
  return firstEmptyCode.value
})
const prefixed = (text) => {
  const prefix = String(type.value?.code_prefix || '').trim()
  return !!prefix && normalizeCode(text).startsWith(normalizeCode(prefix))
}

async function onScanned({ value, source = 'manual' }) {
  if (mode.value === 'quick') return quick.value?.handleScan(value, source)
  message.value = ''
  const p = prepareScan(value)
  const text = p.text
  if (!text) return
  // 1. a focused scan field takes the scan (COM scans too), replacing its value
  const focused = document.activeElement?.closest?.('[data-scan-key]')?.dataset?.scanKey || ''
  if (focused && (step.value === 'items' || focused.startsWith('p:') || focused.startsWith('input.'))) {
    const dbl = focused.startsWith('input.') ? '' : doubleOf(text, kindOfSlot(focused), { except: focused })
    if (dbl) return refuse(dbl, source)
    setSlot(focused, text)
    return feedback.ok()
  }
  // an identity value received in this run is a repeat (the double-scan sound), not "already belongs to" (design F5)
  if (step.value === 'items') {
    const saved = [...IDENTITY_KINDS, ...uniqueKinds.value].map((k) => inRun(k, text)).find(Boolean)
    if (saved) return refuse(`Already received in this run: #${saved.n} ${saved.label}`, source)
  }
  let res = null
  try {
    res = await lookupCode(value)
  } catch {
    /* treat as unknown */
  }
  const matches = res?.matches || []
  // 2. a location, a product barcode (the exact GTIN of a type; a GS1 code with a serial number is a device), a reserved
  // pre-printed code, an existing item
  const loc = matches.find((m) => m.entity_type === 'location')
  const prod = !p.gs1['21'] && matches.find((m) => m.entity_type === 'item_type')
  if (loc && (step.value === 'setup' || matches.length === 1) && needLocation.value) {
    location.value = { id: loc.id, name: loc.location.name, path: loc.location.full_path }
    feedback.ok()
    return (message.value = `Location: ${loc.location.full_path}`)
  }
  if (step.value === 'setup' && needLocation.value && !location.value && !matches.length && res?.offline && !detectTracking(text).length) {
    location.value = { code: text, name: text, path: `${text} (offline)` }
    feedback.warn()
    return (message.value = 'Location not known on this device - it will be checked when the queue is sent')
  }
  if (prod && types.value.some((t) => t.id === prod.id)) {
    typeId.value = prod.id
    feedback.ok()
    return (message.value = `Type: ${find.type(prod.id)?.name}`)
  }
  if (step.value === 'setup') {
    const key = armed.value.startsWith('p:') ? armed.value.slice(2) : batchPrompts.value.find((x) => x.target === 'identifier')?.key
    if (key) {
      batch.value = { ...batch.value, [key]: text }
      return feedback.ok()
    }
    return feedback.warn()
  }
  if (res?.reserved_code) {
    const code = res.internal_candidate || text
    const dbl = doubleOf(code, 'code')
    if (dbl) return refuse(dbl, source)
    form.code = code
    return feedback.ok()
  }
  // a parcel's tracking number is not an existing item (re-scanning the parcel label sets its question), and neither is
  // a part number or product barcode (shared by every device of a model): those go on to the rules
  const items = matches.filter((m) => m.entity_type === 'item')
  const existing = items.find((m) => m.match === 'internal' || !['tracking', 'mpn', 'gtin'].includes(m.identifier_kind))
  if (existing) {
    feedback.error()
    return (message.value = `${text} already belongs to ${existing.item.name} (${existing.item.code})`)
  }
  const trackingQ = [...itemPrompts.value, ...batchPrompts.value].find((x) => x.target === 'identifier' && (x.identifier_kind || 'tracking') === 'tracking')
  if (trackingQ && items.length && items.every((m) => m.identifier_kind === 'tracking')) return fillTracking(trackingQ, text, source)
  // 3. scan rules: their values go into their fields, even while the QuickIMS label is highlighted
  const hit = applyRules(p, store.scanRules, { typeId: typeId.value, fields: allFields.value })
  if (hit) return fillFromRule(hit, text, source)
  // 4. no rule: a tracking number goes to its question
  const strongTracking = (res?.tracking || detectTracking(text)).find((t) => t.strength !== 'weak')
  if (strongTracking && trackingQ) return fillTracking(trackingQ, text, source)
  // 5. the highlighted field (the QuickIMS label takes reserved and prefixed codes only, when reserved codes are known)
  const known = !!res && (!res.offline || !!res.reserved_known)
  let slot = armed.value
  if (o.value.code !== 'auto' && !form.code && (!known || prefixed(text) || !firstEmptyCode.value)) slot = 'code'
  // 6. a value already in the form, or received in this run, is not filled again
  const dbl = doubleOf(text, kindOfSlot(slot || 'x'))
  if (dbl) return refuse(dbl, source)
  setSlot(slot || 'x', text)
  feedback.read(source)
}
function fillTracking(q, text, source) {
  const key = `p:${q.key}`
  const dbl = q.scope === 'item' ? doubleOf(text, 'tracking', { except: key }) : ''
  if (dbl) return refuse(dbl, source)
  setSlot(key, text)
  feedback.ok()
}

/** A rule's values into their fields: empty fields are filled, a filled field is never overwritten. */
function fillFromRule(hit, text, source) {
  const values = Object.fromEntries(Object.entries(hit.values).filter(([ref]) => ref !== 'ignore'))
  const { attributes, identifiers } = materialize(values, allFields.value)
  if (!Object.keys(attributes).length && !identifiers.length) {
    feedback.warn()
    return (message.value = `Not saved: ${text}`)
  }
  const before = codeSlots() // the values of one scan are not doubles of each other (one label, two fields)
  let filled = 0
  let conflict = null
  let dbl = ''
  const next = { ...form.attributes }
  for (const [key, v] of Object.entries(attributes)) {
    const f = fieldOf(key)
    const kind = KIND_RE.test(key) ? key : 'other'
    const cur = form.attributes[key]
    if (hasValue(cur)) {
      if (same(kind, cur, v)) dbl ||= `Already scanned: ${f?.label || key} of this item`
      else conflict ||= { label: f?.label || key, old: String(cur) }
      continue
    }
    const again = f?.type === 'code' || f?.lookup ? doubleOf(v, kind, { except: `f:${key}`, slots: before }) : ''
    if (again) {
      dbl ||= again
      continue
    }
    next[key] = v
    filled++
  }
  form.attributes = next
  for (const i of identifiers) {
    const again = doubleOf(i.value, i.kind, { slots: before })
    if (again) {
      dbl ||= again
      continue
    }
    form.extra.push({ kind: i.kind, value: i.value })
    filled++
  }
  if (conflict) {
    feedback.warn()
    message.value = `${conflict.label} is already filled (${conflict.old}). Save this item first, or clear the field.`
  } else if (filled) feedback.ok()
  else if (dbl) refuse(dbl, source)
}

// A keyboard-mode scan typed into a focused field (FieldInputs, PromptFields): cleaned there, checked for doubles here and
// confirmed - no rule routing, the person chose the field. A double gets the field's earlier value back.
function onFieldScanned(key, value, source, previous) {
  const dbl = doubleOf(value, kindOfSlot(`f:${key}`), { except: `f:${key}` })
  if (dbl) {
    form.attributes = { ...form.attributes, [key]: previous }
    return refuse(dbl, source)
  }
  message.value = ''
  feedback.ok()
}
function onPromptScanned(key, value, source, previous) {
  const p = promptOf(key)
  const dbl = p?.scope === 'item' ? doubleOf(value, kindOfSlot(`p:${key}`), { except: `p:${key}` }) : ''
  if (dbl) {
    form.prompts = { ...form.prompts, [key]: previous }
    return refuse(dbl, source)
  }
  message.value = ''
  feedback.ok()
}
const codeAtFocus = ref('')
function onCodeScanned(value, source) {
  const text = prepareScan(value).text
  const dbl = doubleOf(text, 'code', { except: 'code' })
  if (dbl) {
    form.code = codeAtFocus.value
    return refuse(dbl, source)
  }
  form.code = text
  message.value = ''
  feedback.ok()
}

// Scans are handled one at a time, in arrival order (a lookup may wait for the network); the lines of a multi-line code
// from the COM scanner are joined first (scan rules read them as one scan).
let chain = Promise.resolve()
function inOrder(scan) {
  const handled = chain.then(() => onScanned(scan))
  chain = handled.catch(() => {}) // a scan that failed does not hold up the next ones
  return handled // (joinBursts reports the error, as the scan bus does)
}
let off = null
let joiner = null
onMounted(() => {
  joiner = joinBursts(inOrder, { typeId: () => (mode.value === 'quick' ? quick.value?.typeId() ?? null : typeId.value) })
  off = onScan(joiner)
})
onBeforeUnmount(() => {
  off?.()
  joiner?.cancel()
})
// Quick scan's own scan field (manual entry) goes through the same joiner
const fromQuick = (value, source) => joiner?.({ value, source })

function start() {
  const missing = missingRequired(batchPrompts.value, batch.value)
  if (!typeId.value) return toast('Choose an item type', 'err')
  if (needLocation.value && !location.value && o.value.location.mode !== 'none') return toast('Scan or choose the location', 'err')
  if (missing.length) return toast(`Fill in: ${missing.join(', ')}`, 'err')
  writeLocal(lastTypeKey, String(typeId.value))
  rememberInputs(typeId.value, nameInput.value)
  step.value = 'items'
}

function resetItem() {
  Object.assign(form, { code: '', name: '', quantity: 1, attributes: {}, prompts: defaultsFor(itemPrompts.value), extra: [] })
  autoName.value = false
  errors.value = {}
}

// ---- the name preview ----------------------------------------------------------------------------------------------
function basePayload() {
  const payload = { identifiers: form.extra.filter((x) => x.value) }
  applyPrompts(batchPrompts.value, batch.value, payload)
  applyPrompts(itemPrompts.value, form.prompts, payload)
  return payload
}
const nameValues = computed(() => {
  const l = location.value
  const p = basePayload()
  const attributes = { ...form.attributes, ...(p.attributes || {}) }
  return {
    statusId: o.value.status_id ?? null,
    location: l ? { name: l.name || '', path: l.path || l.name || '', code: l.code || '' } : null,
    attributes,
    identifiers: formIdentifiers(p.identifiers || [], attributes, allFields.value),
    code: form.code,
    quantity: type.value?.tracking === 'bulk' ? Number(form.quantity) || 0 : 1,
  }
})

/** The identity keys of an item saved in this run: its identity fields and identifiers. */
function savedKeys(payload) {
  const values = Object.fromEntries(Object.entries(payload.attributes || {}).map(([k, v]) => [`f.${k}`, v]))
  const keys = identityOf(values, allFields.value).map((i) => i.key)
  for (const i of payload.identifiers || []) for (const x of identityOf({ [`ident.${i.kind}`]: i.value }, allFields.value)) keys.push(x.key)
  return keys
}

async function save() {
  const missingFields = fields.value.filter((f) => f.required && (form.attributes[f.key] === undefined || form.attributes[f.key] === '')).map((f) => f.label)
  const missing = [...missingFields, ...missingRequired(itemPrompts.value, form.prompts)]
  if (o.value.code === 'scan' && !form.code) missing.unshift('QuickIMS label')
  if (missing.length) {
    feedback.error()
    return toast(`Fill in: ${missing.join(', ')}`, 'err')
  }
  const names = nameRequest({ editing: false, name: form.name, inputs: nameInput.value, typeId: typeId.value })
  const payload = {
    workflow_id: props.wf.id, item_type_id: typeId.value, code: form.code || null, name: names.name,
    status_id: o.value.status_id, location: location.value ? (location.value.id ? { id: location.value.id } : { code: location.value.code }) : null,
    quantity: type.value?.tracking === 'bulk' ? Number(form.quantity) : null, attributes: { ...form.attributes },
    identifiers: form.extra.filter((x) => x.value), merge: o.value.merge_stock,
  }
  if (Object.keys(names.name_input).length) payload.name_input = names.name_input
  applyPrompts(batchPrompts.value, batch.value, payload)
  applyPrompts(itemPrompts.value, form.prompts, payload)
  const label = `${type.value?.name}${form.code ? ' ' + form.code : ''}`
  const sub = location.value ? `→ ${location.value.path || location.value.name}` : ''
  resetItem()
  const row = await run('receive', payload, label, sub, { keys: savedKeys(payload) })
  if (row.status === 'applied' && row.result?.item) {
    const printer = devicePrinter()
    if (o.value.print.mode === 'auto' && printsDirectly(printer) && net.online && !payload.code) {
      printLabels({ printer, targets: [{ type: 'item', id: row.result.item.id }], template_id: o.value.print.template_id, copies: o.value.print.copies || 1 })
        .catch((e) => toastPrintError(e, 'Label not printed'))
    } else if (o.value.print.mode === 'ask' || (o.value.print.mode === 'auto' && !printer && !payload.code)) {
      printFor.value = row.result.item
    }
  } else if (row.status === 'error') {
    message.value = row.error
  }
}
resetItem()
</script>

<template>
  <div>
    <QuickReceive v-if="mode === 'quick'" ref="quick" :wf="wf" @scan="fromQuick">
      <template #mode>
        <div class="field mode-field">
          <div class="pill-toggle mode-toggle" data-testid="receive-mode" role="group" aria-label="Receive mode">
            <button type="button" data-mode="one" @click="setMode('one')">One by one</button>
            <button type="button" class="on" data-mode="quick" aria-pressed="true">Quick scan</button>
          </div>
        </div>
      </template>
    </QuickReceive>

    <template v-else>
      <div v-if="step === 'setup'" class="card">
        <div v-if="offer.offered" class="field mode-field">
          <div class="pill-toggle mode-toggle" data-testid="receive-mode" role="group" aria-label="Receive mode">
            <button type="button" class="on" data-mode="one" aria-pressed="true">One by one</button>
            <button type="button" data-mode="quick" @click="setMode('quick')">Quick scan</button>
          </div>
        </div>
        <p v-else-if="offer.help" class="small muted mode-help" data-testid="receive-mode-help">{{ offer.help }}</p>
        <div class="field">
          <label>Item type</label>
          <select v-model="typeId"><option v-for="t in types" :key="t.id" :value="t.id">{{ t.name }}</option></select>
          <span class="help">Tip: scan the product's barcode (EAN/UPC) to choose its type, if the type has that code.</span>
        </div>
        <div v-if="o.location.mode !== 'none'" class="field">
          <label>Put into</label>
          <div class="input-group">
            <button class="btn" type="button" style="flex: 1; justify-content: flex-start" :disabled="o.location.mode === 'fixed'" @click="pickLoc = true">
              <Icon name="map-marker" size="sm" /> {{ location?.path || location?.name || 'Scan the location label or choose…' }}
            </button>
          </div>
        </div>
        <PromptFields v-if="batchPrompts.length" v-model="batch" :prompts="batchPrompts" :armed-key="armed.startsWith('p:') ? armed.slice(2) : ''" @scanned="onPromptScanned" />
        <NameInputs v-if="asked.length" v-model="nameInput" :type-id="typeId" />
        <div v-if="message" class="notice info small">{{ message }}</div>
        <button class="btn primary large block" type="button" @click="start">Start receiving</button>
      </div>

      <template v-else>
        <div class="card">
          <div class="row wrap mb small">
            <span class="chip info">{{ type?.name }}</span>
            <span v-if="location" class="chip"><Icon name="map-marker" size="sm" /> {{ location.path || location.name }}</span>
            <span v-for="p in batchPrompts.filter((x) => batch[x.key])" :key="p.key" class="chip">{{ p.label }}: {{ batch[p.key] }}</span>
            <span v-if="askedChip" class="chip" data-testid="receive-prefix">Prefix: {{ askedChip }}</span>
            <button class="btn ghost small" type="button" @click="step = 'setup'">Change</button>
          </div>
          <form @submit.prevent="save">
            <div class="form-grid two">
              <div v-if="o.code !== 'auto'" class="field" :class="{ armed: armed === 'code', required: o.code === 'scan' }" data-scan-key="code" @focusin="codeAtFocus = form.code">
                <label>QuickIMS label</label>
                <ScanField v-model="form.code" code-mode :placeholder="o.code === 'scan' ? 'Scan the pre-printed label' : 'Scan a pre-printed label, or leave empty'" @scan="onCodeScanned" />
              </div>
              <NameField v-model="form.name" v-model:auto-name="autoName" v-model:inputs="nameInput" :type-id="typeId" :values="nameValues" :show-inputs="false" />
              <div v-if="type?.tracking === 'bulk'" class="field">
                <label>Quantity ({{ type.unit }})</label>
                <input v-model.number="form.quantity" type="number" min="0" step="any" />
              </div>
            </div>
            <FieldInputs v-if="fields.length" v-model="form.attributes" :fields="fields" :errors="errors" :armed-key="armed.startsWith('f:') ? armed.slice(2) : ''" @scanned="onFieldScanned" />
            <PromptFields v-if="itemPrompts.length" v-model="form.prompts" :prompts="itemPrompts" :armed-key="armed.startsWith('p:') ? armed.slice(2) : ''" @scanned="onPromptScanned" />
            <div v-if="form.extra.length" class="small mb">Extra codes: <span v-for="(x, i) in form.extra" :key="i" class="chip"><span v-if="x.kind && x.kind !== 'other'" class="muted">{{ refShort(`ident.${x.kind}`, typeId) }}</span> {{ x.value }} <a href="#" @click.prevent="form.extra.splice(i, 1)">×</a></span></div>
            <div v-if="message" class="notice warn small">{{ message }}</div>
            <button class="btn primary large block" type="submit"><Icon name="check" /> Save item</button>
          </form>
        </div>
        <OpLog :rows="rows" :state-of="stateOf" :counts="counts" @print="printFor = $event" />
      </template>
    </template>

    <LocationPicker v-if="pickLoc" @pick="location = $event; pickLoc = false" @close="pickLoc = false" />
    <PrintDialog v-if="printFor" :targets="[{ type: 'item', id: printFor.id }]" :title="`Label for ${printFor.name}`"
      :default-template="o.print?.template_id ?? null" :default-copies="o.print?.copies || 1" @close="printFor = null" />
  </div>
</template>

<style scoped>
.mode-field { margin-bottom: 0.9rem; }
.mode-toggle { width: 100%; }
.mode-toggle button { flex: 1; min-height: 44px; }
.mode-help { margin-bottom: 0.9rem; }
</style>
