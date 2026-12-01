<script setup>
// New item / Edit item.
// Names (design F1): the Name row is a NameField - for a new item whose type has an automatic name the box stays
// empty and shows the name the item will get; Save sends name null and the asked values, and the server renders the
// name. Edit item: Auto-name → Use it renames from the rule on Save.
// Scans (design F2 "One by one", F3a, F5), in this order: a scan while one of the form's scan fields has focus goes into
// that field (COM scans too); a scan rule that fits fills its fields (never over a filled one); else the highlighted
// field takes it - the QuickIMS label first for a new item, except that with known reserved codes (online, or offline
// once this device's code index has their list) a plain serial number goes to the first empty code field. A value already in another code field of this form is not
// filled again: the "Already scanned" sound and "Already in this form: …". Values are stored without AIM ids and
// control characters. Lines of one multi-line code from the COM scanner are joined (lib/scanner/burst.js).
// Errors: a field's own error ("Please check the fields", 422) keeps the view and the focus on the first field with an
// error - in view where it is, scrolled to only when it is out of sight. An error without a field scrolls its message
// (above the form) into view. A Create whose answer is lost may have created the item: the message and a toast say so,
// and "Check the Items list" looks for it in place (lib/items/lostcreate.js) - "Found: <the item>" with a link, or "Not
// found in the Items list - you can create it again" - while the form stays as it is. Until the check has found nothing,
// the next Create asks first instead of sending a second copy. Leaving the form meanwhile (e.g. to the item found)
// keeps it in this page's history entry: Back brings back the input, the message, the result and the question.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import ScanField from '@/components/ScanField.vue'
import NameField from '@/components/fields/NameField.vue'
import { api, get, net, patch, post, qs } from '@/lib/api'
import { normalizeIdentifier } from '@/lib/codes'
import { IDENTITY_KINDS, KIND_LABELS } from '@/lib/fields/catalog'
import { cleanInputs, formIdentifiers, nameRequest, rememberInputs } from '@/lib/fields/naming'
import { checkPlan, foundByLookup, foundBySearch, foundRecent, mergeFound, recentSince, uniqueKeys } from '@/lib/items/lostcreate'
import { lookupCode } from '@/lib/lookup'
import { codeIndex } from '@/lib/offline/codeindex'
import { submitOp } from '@/lib/offline/queue'
import { printLabels, printsDirectly, toastPrintError } from '@/lib/printing'
import { materialize } from '@/lib/scan/materialize'
import { applyRules, prepareScan } from '@/lib/scan/rules'
import { joinBursts } from '@/lib/scanner/burst'
import { onScan } from '@/lib/scanner/bus'
import { doubleScan } from '@/lib/scanner/session'
import { categoryPath, devicePrinter, find, itemFields, store } from '@/lib/store'
import { detectTracking } from '@/lib/tracking'
import { confirmDialog, feedback, toast } from '@/lib/ui'

const props = defineProps({ id: { type: Number, default: null } })
const route = useRoute()
const router = useRouter()
const editing = computed(() => !!props.id)
const saving = ref(false)
const errors = ref({})
const formError = ref('')
const errorBox = ref(null)
const detailsRef = ref(null) // the Details fields (FieldInputs): where a field's own error shows
// A Create whose answer was lost (the connection broke, or the proxy gave up waiting): QuickIMS may have created the
// item. Until the Items list check has found nothing, the next Create asks before it sends (a second copy would get the
// same serial number).
const mayExist = ref(false)
const lostAt = ref(0) // when that Create was sent (this device's clock)
// the Items list checked in place: {state: 'busy' | 'found' | 'none' | 'error', found: [], error, of: the values checked}
const check = ref(null)
const pickLoc = ref(false)
const printAfter = ref(!!devicePrinter())

const form = reactive({
  item_type_id: null, name: '', code: '', category_id: null, status_id: null, location: null, quantity: 1,
  attributes: {}, notes: '', identifiers: [],
})
// names: Auto-name chosen on an edited item, and the values the type's rule asks ({key: value})
const autoName = ref(false)
const nameInput = ref({})
// edit item: what was loaded - its code, its stored identifiers (by id) and its recorded asked values
const stored = ref(null)
const type = computed(() => find.type(form.item_type_id))
const fields = computed(() => itemFields(form.item_type_id, form.category_id))

onMounted(async () => {
  if (editing.value) {
    try {
      const it = await get(`/api/items/${props.id}`)
      Object.assign(form, {
        item_type_id: it.type?.id, name: it.name, code: it.code, category_id: it.category?.id ?? null, status_id: it.status?.id ?? null,
        location: it.location, quantity: it.quantity, attributes: { ...it.attributes }, notes: it.notes || '', identifiers: [],
      })
      stored.value = { code: it.code, identifiers: it.identifiers || [], name_input: it.name_input || {} }
      nameInput.value = { ...(it.name_input || {}) }
    } catch (e) {
      formError.value = e.message
    }
    return
  }
  const draft = window.history.state?.[DRAFT_KEY]
  if (draft?.form) return restoreDraft(draft) // Back to a form left after a lost answer
  const q = route.query
  form.item_type_id = Number(q.type_id) || store.itemTypes.find((t) => !t.is_archived)?.id || null
  if (q.code) form.code = String(q.code)
  if (q.identifier) {
    const value = String(q.identifier)
    const t = detectTracking(value)
    form.identifiers.push({ kind: t.length && t[0].strength !== 'weak' ? 'tracking' : 'serial', value })
  }
  if (q.location_id) {
    try {
      const loc = await get(`/api/locations/${q.location_id}`)
      form.location = { id: loc.id, name: loc.name, path: loc.full_path, code: loc.code }
    } catch {
      /* ignore */
    }
  }
})

watch(
  () => form.item_type_id,
  (id, old) => {
    const t = find.type(id)
    if (!t || editing.value) return
    if (old === null || old === undefined || form.category_id === find.type(old)?.category_id) form.category_id = t.category_id
    form.status_id = t.default_status_id || store.statuses.find((s) => s.is_default)?.id || null
  },
)

// ---- what the name preview reads ------------------------------------------------------------------------------------
const nameValues = computed(() => {
  const l = form.location
  const location = l ? { name: l.name || '', path: l.path || l.full_path || l.name || '', code: l.code || '' } : null
  const quantity = type.value?.tracking === 'bulk' ? Number(form.quantity) || 0 : 1
  if (editing.value) {
    // as the server renders an Auto-name: the item's own identifiers by id, then the lookup fields as they are now
    const own = [...(stored.value?.identifiers || [])]
      .filter((i) => !String(i.source || '').startsWith('field:'))
      .sort((a, b) => a.id - b.id)
      .map((i) => ({ kind: i.kind, value: i.value }))
    return { statusId: form.status_id, location, attributes: form.attributes, identifiers: [...own, ...formIdentifiers([], form.attributes, fields.value)], code: stored.value?.code || form.code, quantity, notes: form.notes }
  }
  const codes = form.identifiers.filter((i) => String(i.value || '').trim())
  return { statusId: form.status_id, location, attributes: form.attributes, identifiers: formIdentifiers(codes, form.attributes, fields.value), code: form.code, quantity, notes: form.notes }
})

// ---- scan slots --------------------------------------------------------------------------------------------------------
// Keys (the data-scan-key of their wrappers): '__code' (QuickIMS label, new items), 'f:<key>' (custom fields, from
// FieldInputs), 'x:<n>' (Other codes; on an edited item the codes to add), 'input.<key>' (asked values, NameInputs).
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const hasValue = (v) => v !== null && v !== undefined && String(v).trim() !== ''
const fieldOf = (key) => fields.value.find((f) => f.key === key)
const kindLabel = (kind) => KIND_LABELS[kind] || fieldOf(kind)?.label || kind || 'Code'
const fieldKind = (key) => (KIND_RE.test(key) ? key : 'other')

/** The code values in this form now: [{key, kind, value, label}] - a scan that repeats one is a double. */
function codeSlots() {
  const out = []
  if (!editing.value && hasValue(form.code)) out.push({ key: '__code', kind: 'code', value: String(form.code), label: 'QuickIMS label code' })
  for (const f of fields.value) {
    if (f.type === 'code' && hasValue(form.attributes[f.key])) out.push({ key: `f:${f.key}`, kind: fieldKind(f.key), value: String(form.attributes[f.key]), label: f.label || f.key })
  }
  form.identifiers.forEach((i, n) => {
    if (hasValue(i.value)) out.push({ key: `x:${n}`, kind: i.kind || 'other', value: String(i.value), label: kindLabel(i.kind) })
  })
  // an edited item's own codes (not its fields' mirrors) are in this form too
  for (const i of stored.value?.identifiers || []) {
    if (editing.value && !String(i.source || '').startsWith('field:') && hasValue(i.value)) out.push({ key: `s:${i.id}`, kind: i.kind || 'other', value: String(i.value), label: kindLabel(i.kind) })
  }
  return out
}
/** The slot that already holds this value (compared as the server compares codes of that slot's kind), or null. */
function findDouble(value, { except = '', slots = codeSlots() } = {}) {
  if (!hasValue(value)) return null
  const v = String(value).trim()
  return slots.find((s) => s.key !== except && normalizeIdentifier(v, s.kind) === normalizeIdentifier(s.value, s.kind)) || null
}
function refuseDouble(slot, source) {
  // the "Already scanned" sound when This device → Feedback plays it in the item form, else the warning
  doubleScan('item_form', source, 'warn')
  toast(`Already in this form: ${slot.label}`, 'warn')
}

function slotExists(key) {
  if (key === '__code') return !editing.value
  if (key.startsWith('f:')) return !!fieldOf(key.slice(2))
  if (key.startsWith('x:')) return !!form.identifiers[Number(key.slice(2))]
  return key.startsWith('input.')
}
function setSlot(key, value) {
  if (key === '__code') form.code = value
  else if (key === 'x:new') form.identifiers.push({ kind: 'other', value })
  else if (key.startsWith('f:')) form.attributes = { ...form.attributes, [key.slice(2)]: value }
  else if (key.startsWith('x:')) {
    const i = form.identifiers[Number(key.slice(2))]
    if (i) i.value = value
  } else if (key.startsWith('input.')) nameInput.value = { ...nameInput.value, [key.slice('input.'.length)]: value }
}
const slotValue = (key) => (key === '__code' ? form.code : key.startsWith('x:') ? form.identifiers[Number(key.slice(2))]?.value ?? '' : '')
const isCodeSlot = (key) => key === '__code' || key.startsWith('x:') || (key.startsWith('f:') && fieldOf(key.slice(2))?.type === 'code')

/** The highlighted field: what a scan goes into when no field has focus and no scan rule fits it. */
const armedKey = computed(() => {
  const empty = fields.value.find((f) => f.type === 'code' && !hasValue(form.attributes[f.key]))?.key || ''
  if (!editing.value && !form.code) return (net.online || codeIndex.reservedKnown) && empty ? empty : '__code'
  return empty
})

/**
 * Whether the QuickIMS label slot should take this scan: reserved pre-printed codes are known online (the lookup
 * says) and offline when this device's code index has their list (lookupCode() answers from it), so a plain serial
 * number goes on to the code fields; when they are not known the routing is as before (the slot takes it).
 * -> {take, code}
 */
async function labelSlotTakes(text) {
  const prefix = String(type.value?.code_prefix || '').trim()
  if (prefix && text.toUpperCase().startsWith(prefix.toUpperCase())) return { take: true, code: text }
  try {
    const res = await lookupCode(text)
    if (!res || (res.offline && !res.reserved_known)) return { take: true, code: text }
    return res.reserved_code ? { take: true, code: res.internal_candidate || text } : { take: false }
  } catch {
    return { take: true, code: text }
  }
}

async function handleScan({ value, source = 'manual' }) {
  const p = prepareScan(value)
  const text = p.text
  if (!text) return
  // 1. a field of this form has focus: the scan goes into it, replacing its value
  const focused = document.activeElement?.closest?.('[data-scan-key]')?.dataset?.scanKey || ''
  if (focused && slotExists(focused)) {
    if (isCodeSlot(focused)) {
      const dbl = findDouble(text, { except: focused })
      if (dbl) return refuseDouble(dbl, source)
    }
    setSlot(focused, text)
    return feedback.ok()
  }
  // 3. a scan rule that fits fills its fields, even while the QuickIMS label is highlighted
  const hit = applyRules(p, store.scanRules, { typeId: form.item_type_id, fields: fields.value })
  if (hit) return fillFromRule(hit, text, source)
  // 5. the highlighted field
  const empty = fields.value.find((f) => f.type === 'code' && !hasValue(form.attributes[f.key]))?.key || ''
  let key = empty ? `f:${empty}` : ''
  let fill = text
  if (!editing.value && !form.code) {
    const label = empty ? await labelSlotTakes(text) : { take: true, code: text }
    if (label.take) {
      key = '__code'
      fill = label.code
    }
  }
  if (!key) {
    if (editing.value) {
      feedback.warn()
      return toast('Not used: no empty scannable field', 'warn')
    }
    key = 'x:new'
  }
  // 6. a value already in this form is not filled again
  const dbl = findDouble(fill)
  if (dbl) return refuseDouble(dbl, source)
  setSlot(key, fill)
  feedback.ok()
}

/** A rule's values into their fields: empty fields are filled, a filled field is never overwritten. */
function fillFromRule(hit, text, source) {
  const { attributes, identifiers } = materialize(hit.values, fields.value)
  if (!Object.keys(attributes).length && !identifiers.length) {
    feedback.warn()
    return toast(`Not saved: ${text}`, 'warn')
  }
  const before = codeSlots() // values of this one scan are not doubles of each other (one label, two fields)
  let filled = 0
  let conflict = null
  let same = null
  const nextAttrs = { ...form.attributes }
  for (const [key, v] of Object.entries(attributes)) {
    const f = fieldOf(key)
    const label = f?.label || key
    const cur = form.attributes[key]
    if (hasValue(cur)) {
      if (normalizeIdentifier(String(cur), fieldKind(key)) === normalizeIdentifier(String(v), fieldKind(key))) same ||= { label }
      else conflict ||= { label, old: String(cur) }
      continue
    }
    const dbl = f?.type === 'code' ? findDouble(v, { except: `f:${key}`, slots: before }) : null
    if (dbl) {
      same ||= dbl
      continue
    }
    nextAttrs[key] = v
    filled++
  }
  form.attributes = nextAttrs
  for (const i of identifiers) {
    const dbl = findDouble(i.value, { slots: before })
    if (dbl) {
      same ||= dbl
      continue
    }
    form.identifiers.push({ kind: i.kind, value: i.value })
    filled++
  }
  if (conflict) {
    feedback.warn()
    toast(`${conflict.label} is already filled (${conflict.old}). Save this item first, or clear the field.`, 'warn')
  } else if (filled) feedback.ok()
  else if (same) refuseDouble(same, source)
}

// scans are handled one at a time, in order (a lookup may wait for the network)
let chain = Promise.resolve()
function onBusScan(scan) {
  chain = chain.then(() => handleScan(scan)).catch((e) => {
    console.error('Scan handler failed', e)
    feedback.error()
    toast(e?.message || 'Could not process the scan', 'err')
  })
  return chain
}
let off = null
let joiner = null
onMounted(() => {
  joiner = joinBursts(onBusScan, { typeId: () => form.item_type_id })
  off = onScan(joiner)
})
onBeforeUnmount(() => {
  off?.()
  joiner?.cancel()
})

// A keyboard-mode scan typed into a focused field (ScanField): cleaned in place, checked for doubles, confirmed.
function onFieldScanned(key, value, source, previous) {
  const dbl = findDouble(value, { except: `f:${key}` })
  if (dbl) {
    form.attributes = { ...form.attributes, [key]: previous }
    return refuseDouble(dbl, source)
  }
  feedback.ok()
}
// the value a QuickIMS label or code box had when it got the focus: a refused scan puts it back
const atFocus = {}
function rememberFocus(key) {
  atFocus[key] = slotValue(key)
}
function onSlotScanned(key, value, source) {
  const text = prepareScan(value).text
  const dbl = findDouble(text, { except: key })
  if (dbl) {
    setSlot(key, atFocus[key] ?? '')
    return refuseDouble(dbl, source)
  }
  setSlot(key, text)
  feedback.ok()
}

// ---- saving --------------------------------------------------------------------------------------------------------------
function payload() {
  return {
    item_type_id: form.item_type_id, name: form.name || null, code: form.code || null, category_id: form.category_id,
    status_id: form.status_id, location_id: form.location?.id ?? null, quantity: type.value?.tracking === 'bulk' ? Number(form.quantity) : null,
    attributes: form.attributes, notes: form.notes, identifiers: form.identifiers.filter((i) => i.value.trim()),
  }
}
const askedGiven = () => Object.keys(cleanInputs(nameInput.value, { dropEmpty: true })).length > 0

/** The error above the form into view, and read out (role=alert; the focus moves to it): it is out of sight of Create. */
async function showError() {
  await nextTick()
  const box = errorBox.value
  if (!box) return
  box.scrollIntoView({ block: 'center' })
  box.focus({ preventScroll: true })
}
/** Whether all of `el` shows between the top bar and the bottom navigation (phones). */
function inView(el) {
  const r = el.getBoundingClientRect()
  const top = document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0
  const nav = document.querySelector('.bottomnav')
  const bottom = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : window.innerHeight
  return r.top >= top && r.bottom <= bottom
}
/**
 * A field's own error (422 "Please check the fields"): the focus goes to the first field with an error, which stays in
 * view where it is (it is scrolled to only when it is out of sight) - the box above the form says the rest.
 * -> false when no field of the form shows one of the errors (then the box is the place).
 */
async function showFieldError() {
  if (!Object.keys(errors.value || {}).length) return false
  await nextTick()
  const field = detailsRef.value?.$el?.querySelector?.('.field .error')?.closest('.field')
  if (!field) return false
  if (!inView(field)) field.scrollIntoView({ block: 'center' })
  field.querySelector('input:not([type=hidden]), select, textarea')?.focus({ preventScroll: true })
  return true
}
// ---- after a Create whose answer was lost: the Items list checked in place (lib/items/lostcreate.js) -------------------
/**
 * Look for the item the lost Create may have made, without leaving the form: its identifying codes through the lookup
 * (and the Items list search for such a field without "Find by scanning"), else the items of its type made since then
 * with its values. The result shows in the message above the form, brought into view. Nothing found: the next Create
 * sends without asking. The check cannot run (QuickIMS still unreachable): it says so, and Create still asks.
 */
async function checkItemsList() {
  if (check.value?.state === 'busy') return
  const kinds = [...IDENTITY_KINDS, ...uniqueKeys([...store.itemTypes, ...store.categories])]
  const plan = checkPlan({ code: form.code, name: form.name, attributes: form.attributes, identifiers: form.identifiers }, fields.value, kinds, kindLabel)
  const of = checkedValues()
  check.value = { state: 'busy', found: [], error: '', of }
  try {
    let found = []
    if (plan.lookup.length) {
      const res = await post('/api/lookup/batch', { codes: plan.lookup.map((e) => e.value) })
      found = foundByLookup(res?.results, plan.lookup, kinds)
    }
    for (const e of plan.search) {
      const page = await get('/api/items', { q: e.value, include_closed: true, sort: 'created', per_page: 50 })
      found = mergeFound(found, foundBySearch(page?.items, e))
    }
    if (plan.recent) {
      const params = { type_id: form.item_type_id, q: plan.recent.hint, include_closed: true, sort: 'created', per_page: 50 }
      const res = await api('GET', `/api/items${qs(params)}`, undefined, { raw: true })
      const page = await res.json()
      const since = recentSince({ lostAt: lostAt.value, now: Date.now(), serverNow: Date.parse(res.headers.get('date') || '') })
      found = foundRecent(page?.items, plan.recent, since)
    }
    check.value = { state: found.length ? 'found' : 'none', found, error: '', of }
    if (!found.length && of === checkedValues()) mayExist.value = false
  } catch (e) {
    check.value = { state: 'error', found: [], error: e.message, of }
  }
  showError()
}
// An answer counts (it is shown and the next Create asks by it) only while the form holds the values it was given; after
// a change the question is the general one again, and Check the Items list looks for the new values.
const checkedValues = () => JSON.stringify([form.item_type_id, form.code, form.name, form.attributes, form.identifiers])
const checked = computed(() => (check.value && (check.value.state === 'busy' || check.value.of === checkedValues()) ? check.value : null))
const madeAt = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

// ---- the form kept for Back while a lost answer is pending -----------------------------------------------------------
// Leaving the form after a lost answer (e.g. to an item the check found) keeps it in this page's history entry, so Back
// brings back what was entered, the message, the check's result and the question before a second Create. The kept form
// is used once (a reload afterwards starts empty, as before); a new "New item" is a new entry and starts empty; a Create
// that succeeds replaces the entry. A used or dropped form is set to null, not removed: the router merges its own copy
// of the entry's state under the browser's when it leaves the page, and must not bring an old one back.
const DRAFT_KEY = 'qimsItemDraft'
const lostPending = () => !editing.value && (mayExist.value || !!check.value)
function writeDraft(value) {
  try {
    window.history.replaceState({ ...(window.history.state || {}), [DRAFT_KEY]: value }, '')
  } catch {
    /* the browser keeps no state here: Back starts an empty form, as before */
  }
}
function keepDraft() {
  let draft = null
  try {
    draft = JSON.parse(JSON.stringify({
      form, nameInput: nameInput.value, printAfter: printAfter.value, formError: formError.value, mayExist: mayExist.value,
      check: check.value?.state === 'busy' ? null : check.value, lostAt: lostAt.value,
    }))
  } catch {
    return
  }
  writeDraft(draft)
}
const dropDraft = () => window.history.state?.[DRAFT_KEY] && writeDraft(null)
async function restoreDraft(d) {
  writeDraft(null) // used once
  Object.assign(form, d.form)
  nameInput.value = d.nameInput || {}
  printAfter.value = !!d.printAfter
  formError.value = d.formError || ''
  mayExist.value = !!d.mayExist
  check.value = d.check || null
  lostAt.value = Number(d.lostAt) || 0
  await nextTick() // the type's watcher has set the type's category and status: the form's own come back
  form.category_id = d.form.category_id ?? null
  form.status_id = d.form.status_id ?? null
}
// (returns nothing: a leave guard's value can cancel or redirect the navigation)
onBeforeRouteLeave(() => {
  if (lostPending()) keepDraft()
  else dropDraft()
})

async function save() {
  if (!editing.value && mayExist.value) {
    const found = checked.value?.state === 'found' ? checked.value.found : []
    if (found.length) {
      // the check found it: a second one only on purpose (a tap beside: Cancel)
      const names = found.slice(0, 3).map((it) => `${it.name} (${it.code})`).join(', ') + (found.length > 3 ? ` and ${found.length - 3} more` : '')
      const again = await confirmDialog('This item is already in the Items list', `Found: ${names}. Create it again anyway?`, {
        confirmText: 'Create again', danger: true,
      })
      if (!again) return
    } else {
      // the last Create may have made this item: look first, or create it again on purpose (a tap beside: neither)
      const look = await confirmDialog('This item may already exist', 'Check the Items list first, or create it again?', {
        confirmText: 'Check the Items list', cancelText: 'Create again', dismiss: null,
      })
      if (look === null) return
      if (look) return checkItemsList()
    }
    mayExist.value = false
  }
  saving.value = true
  errors.value = {}
  formError.value = ''
  check.value = null
  try {
    let item
    const names = nameRequest({
      editing: editing.value, name: form.name, autoName: autoName.value, inputs: nameInput.value,
      recorded: stored.value?.name_input || {}, typeId: form.item_type_id,
    })
    if (editing.value) {
      const p = payload()
      const body = {
        item_type_id: p.item_type_id, category_id: p.category_id, status_id: p.status_id,
        location_id: p.location_id, quantity: p.quantity ?? undefined, attributes: p.attributes, notes: p.notes,
      }
      if (names.auto_name) Object.assign(body, names)
      else if (names.name) body.name = names.name // an emptied box keeps the name, as before
      item = await patch(`/api/items/${props.id}`, body)
      // codes a scan rule found that are no field of the item are added after the save
      const failed = []
      for (const i of p.identifiers) {
        try {
          await post(`/api/items/${item.id}/identifiers`, { kind: i.kind, value: i.value.trim() })
        } catch (e) {
          failed.push(`${i.value}: ${e.message}`)
        }
      }
      if (failed.length) toast(`Code not added - ${failed.join('; ')}`, 'warn')
      if (names.auto_name && askedGiven()) rememberInputs(form.item_type_id, nameInput.value)
    } else {
      if (net.online) {
        const sentAt = Date.now()
        try {
          item = await post('/api/items', { ...payload(), ...names })
        } catch (e) {
          // The proxy answered 502/503 itself (QuickIMS is stopped or restarting): the request did not reach QuickIMS,
          // so the item waits in the queue, as when the app knew it was offline. A connection that broke, or a 504
          // (no answer in time), may have reached QuickIMS and created the item before the answer was lost; the direct
          // POST has no op id that would stop a queued copy from making a second item, so that stays an error.
          if (!e.offline) throw e
          if (e.httpStatus !== 502 && e.httpStatus !== 503) {
            const lost = new Error(`${e.message}. The item may have been created - check the Items list before you create it again.`)
            lost.mayExist = true
            lost.sentAt = sentAt
            throw lost
          }
        }
      }
      if (!item) {
        const p = payload()
        const out = await submitOp('receive', { ...p, ...names, location: p.location_id ? { id: p.location_id } : null, merge: false }, `New ${type.value?.name}`)
        if (out.status === 'error') throw new Error(out.error)
        if (askedGiven()) rememberInputs(form.item_type_id, nameInput.value)
        if (out.status === 'queued') {
          toast('Saved on this device - it will be created when the connection is back', 'warn')
          return router.push('/queue')
        }
        item = out.result.item
      } else if (askedGiven()) rememberInputs(form.item_type_id, nameInput.value)
    }
    if (!editing.value && printAfter.value && printsDirectly(devicePrinter())) {
      const printer = devicePrinter()
      printLabels({ printer, targets: [{ type: 'item', id: item.id }] })
        .then(() => toast(`Label sent to ${printer.name}`, 'ok'))
        .catch((e) => toastPrintError(e, 'Label not printed'))
    }
    toast(editing.value ? 'Saved' : `Created ${item.code}`, 'ok')
    router.replace(`/items/${item.id}`)
  } catch (e) {
    if (e.fieldErrors && typeof e.fieldErrors === 'object') errors.value = e.fieldErrors
    formError.value = e.message
    if (e.mayExist) {
      mayExist.value = true
      lostAt.value = e.sentAt || Date.now()
      toast('The item may have been created - check the Items list', 'err')
    }
    // a field's own error: the view stays with the fields; an error without a field (a lost answer, ...): the box
    if (!(await showFieldError())) showError()
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head"><h1>{{ editing ? 'Edit item' : 'New item' }}</h1></div>
    <div v-if="formError" ref="errorBox" class="notice error form-error" role="alert" tabindex="-1" data-testid="item-form-error">
      <Icon name="alert-circle" size="sm" />
      <div class="form-error-body">
        <div>{{ formError }}</div>
        <template v-if="!editing && (mayExist || checked)">
          <button class="btn" type="button" :disabled="checked?.state === 'busy'" data-testid="item-check-list" @click="checkItemsList">
            <Icon :name="checked?.state === 'busy' ? 'refresh' : 'magnify'" size="sm" :class="{ spin: checked?.state === 'busy' }" />
            {{ checked?.state === 'busy' ? 'Checking the Items list…' : 'Check the Items list' }}
          </button>
          <div v-if="checked && checked.state !== 'busy'" class="form-check" data-testid="item-check-result" :data-state="checked.state">
            <template v-if="checked.state === 'found'">
              <div class="strong">Found:</div>
              <RouterLink v-for="it in checked.found" :key="it.id" :to="`/items/${it.id}`" class="form-check-item" data-testid="item-check-found">
                <span class="form-check-name"><span class="strong">{{ it.name }}</span> <span class="code-tag">{{ it.code }}</span></span>
                <span class="small muted">{{ it.created_at ? `Created ${madeAt(it.created_at)}` : `${it.label}: ${it.value}` }}</span>
              </RouterLink>
            </template>
            <div v-else-if="checked.state === 'none'">Not found in the Items list - you can create it again.</div>
            <div v-else>Could not check the Items list: {{ checked.error }}</div>
          </div>
        </template>
      </div>
    </div>
    <form class="card" @submit.prevent="save">
      <div class="form-grid two">
        <div class="field required">
          <label>Type</label>
          <select v-model="form.item_type_id" required>
            <option v-for="t in store.itemTypes.filter((x) => !x.is_archived || x.id === form.item_type_id)" :key="t.id" :value="t.id">{{ t.name }}</option>
          </select>
        </div>
        <div v-if="!editing" class="field" :class="{ armed: armedKey === '__code' }" data-scan-key="__code" @focusin="rememberFocus('__code')">
          <label for="item-code">QuickIMS label code</label>
          <ScanField id="item-code" v-model="form.code" code-mode placeholder="Scan a pre-printed label, or leave empty" @scan="(v, s) => onSlotScanned('__code', v, s)" />
          <span class="help">Empty = a new code is generated and you can print the label.</span>
        </div>
        <div v-else class="field">
          <label>Status</label>
          <select v-model="form.status_id"><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <NameField
          v-model="form.name"
          v-model:auto-name="autoName"
          v-model:inputs="nameInput"
          :type-id="form.item_type_id"
          :category-id="form.category_id"
          :values="nameValues"
          :editing="editing"
        />
        <div v-if="!editing" class="field">
          <label>Status</label>
          <select v-model="form.status_id"><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select>
        </div>
        <div class="field">
          <label>Category</label>
          <select v-model="form.category_id"><option :value="null">—</option><option v-for="c in store.categories" :key="c.id" :value="c.id">{{ categoryPath(c.id) }}</option></select>
        </div>
        <div class="field">
          <label>Location</label>
          <div class="input-group">
            <button class="btn" type="button" style="flex: 1; justify-content: flex-start" @click="pickLoc = true"><Icon name="map-marker" size="sm" /> {{ form.location?.path || form.location?.name || 'Choose…' }}</button>
            <button v-if="form.location" class="btn ghost icon-only" type="button" @click="form.location = null"><Icon name="close" size="sm" /></button>
          </div>
        </div>
        <div v-if="type?.tracking === 'bulk'" class="field">
          <label>Quantity ({{ type.unit }})</label>
          <input v-model.number="form.quantity" type="number" min="0" step="any" />
        </div>
      </div>

      <template v-if="fields.length">
        <h3 class="mt">Details</h3>
        <FieldInputs ref="detailsRef" v-model="form.attributes" :fields="fields" :errors="errors" :armed-key="armedKey" @scanned="onFieldScanned" />
      </template>

      <template v-if="!editing">
        <h3 class="mt">Other codes</h3>
        <p class="small muted">Manufacturer barcode, asset tag, tracking number… Scanning any of them later finds this item.</p>
        <div v-for="(ident, i) in form.identifiers" :key="i" class="input-group mb" :data-scan-key="`x:${i}`" @focusin="rememberFocus(`x:${i}`)">
          <select v-model="ident.kind" style="max-width: 9rem">
            <option value="serial">Serial</option><option value="gtin">EAN/UPC</option><option value="asset">Asset tag</option>
            <option value="mac">MAC</option><option value="imei">IMEI</option><option value="mpn">Part no.</option>
            <option value="tracking">Tracking</option><option value="other">Other</option>
          </select>
          <ScanField v-model="ident.value" code-mode :camera="false" @scan="(v, s) => onSlotScanned(`x:${i}`, v, s)" />
          <button class="btn ghost icon-only" type="button" @click="form.identifiers.splice(i, 1)"><Icon name="close" size="sm" /></button>
        </div>
        <button class="btn small" type="button" @click="form.identifiers.push({ kind: 'serial', value: '' })"><Icon name="plus" size="sm" /> Add code</button>
      </template>
      <template v-else-if="form.identifiers.length">
        <h3 class="mt">Codes to add</h3>
        <p class="small muted">Read by a scan rule from a scan. They are added to the item when you save.</p>
        <div v-for="(ident, i) in form.identifiers" :key="i" class="input-group mb" :data-scan-key="`x:${i}`" data-testid="code-to-add" @focusin="rememberFocus(`x:${i}`)">
          <span class="chip codes-kind">{{ kindLabel(ident.kind) }}</span>
          <ScanField v-model="ident.value" code-mode :camera="false" @scan="(v, s) => onSlotScanned(`x:${i}`, v, s)" />
          <button class="btn ghost icon-only" type="button" title="Do not add" @click="form.identifiers.splice(i, 1)"><Icon name="close" size="sm" /></button>
        </div>
      </template>

      <div class="field mt"><label>Notes</label><textarea v-model="form.notes"></textarea></div>
      <label v-if="!editing && printsDirectly(devicePrinter())" class="check mb"><input v-model="printAfter" type="checkbox" data-testid="item-print-after" /> Print label on {{ devicePrinter().name }}</label>
      <div class="btn-row">
        <button class="btn primary" :disabled="saving || !form.item_type_id" type="submit"><Icon name="check" size="sm" /> {{ editing ? 'Save' : 'Create' }}</button>
        <button class="btn" type="button" @click="router.back()">Cancel</button>
      </div>
    </form>
    <LocationPicker v-if="pickLoc" @pick="form.location = $event; pickLoc = false" @close="pickLoc = false" />
  </div>
</template>

<style scoped>
.codes-kind { flex-shrink: 0; align-self: center; }
.form-error-body { display: flex; flex-direction: column; align-items: flex-start; gap: 0.5rem; min-width: 0; }
.form-check { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; max-width: 100%; }
.form-check-item { display: flex; flex-direction: column; justify-content: center; min-width: 0; max-width: 100%; padding: 0.2rem 0; }
.form-check-name { overflow-wrap: anywhere; }
/* the recovery controls are touch targets of at least 44 px on phones and touch screens (design principle 9) */
@media (max-width: 639px), (pointer: coarse) {
  .form-error .btn, .form-check-item { min-height: 44px; }
}
/* focused by showError() so that it is read out; the ring stays for keyboard use (:focus-visible) */
.form-error:focus:not(:focus-visible) { outline: none; }
</style>
