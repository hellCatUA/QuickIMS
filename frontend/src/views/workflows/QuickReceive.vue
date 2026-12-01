<script setup>
// Quick scan in Receive (design F2), mounted by ReceiveRunner in quick mode: set up (Q1), scan a whole parcel without
// touching the screen (Q2), review and fix (Q3), confirm - one receive operation per device through the queue - and
// print the labels (Q4). ReceiveRunner's scan handler delegates every scan here (handleScan()); the logic lives in
// lib/receive/batch.js. The batch is saved on this device (IndexedDB kv quickreceive.<workflow id>) after every change,
// op ids before they are sent, so a reload or a closed tab loses nothing and never creates a device twice.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PrintDialog from '@/components/PrintDialog.vue'
import { get, net } from '@/lib/api'
import { formIdentifiers, previewName, rememberInputs } from '@/lib/fields/naming'
import { lookupMany } from '@/lib/lookup'
import { isReserved, localLookup, localLookupMany, queuedIdentities } from '@/lib/offline/codeindex'
import { kvGet, kvSet, storageIsPersistent } from '@/lib/offline/idb'
import { discardOp, discardedIds, flush, opState, queue, submitOps } from '@/lib/offline/queue'
import { errorText, printsDirectly, toastPrintError } from '@/lib/printing'
import * as B from '@/lib/receive/batch'
import { printInChunks } from '@/lib/receive/print'
import { prepareScan } from '@/lib/scan/rules'
import { doubleScan } from '@/lib/scanner/session'
import { can, devicePrinter, find, store } from '@/lib/store'
import { readLocal, writeLocal } from '@/lib/storage'
import { confirmDialog, feedback, toast, uuid } from '@/lib/ui'
import QuickPicker from './quick/QuickPicker.vue'
import QuickResults from './quick/QuickResults.vue'
import QuickReview from './quick/QuickReview.vue'
import QuickRowSheet from './quick/QuickRowSheet.vue'
import QuickScan from './quick/QuickScan.vue'
import QuickSetup from './quick/QuickSetup.vue'

const props = defineProps({ wf: { type: Object, required: true } })
const emit = defineEmits(['scan']) // the manual entry field: back through ReceiveRunner's burst joiner
const route = useRoute()
const router = useRouter()

const o = computed(() => props.wf.options)
const admin = computed(() => can.admin())
const key = B.batchKey(props.wf.id)
const batchPrompts = computed(() => (o.value.prompts || []).filter((p) => p.scope !== 'item'))

const root = ref(null)
const setupRef = ref(null)
const sheet = ref(null)
const batch = ref(null) // the batch being scanned
const saved = ref(null) // an unfinished batch found on this device (the setup offers Continue / Discard)
const persistent = ref(true)
const draft = reactive(B.contextOf({})) // the setup's context, for the next batch
const setupMsg = ref(null)
const banner = ref(null)
// the row that pulses once: a scan found it (Q2, Q3). Cleared when its pulse has run and when the screen changes, so a
// screen that opens later does not replay an old pulse
const flash = ref(null)
let flashTimer = null
function flashRow(row) {
  clearTimeout(flashTimer)
  flash.value = { row, at: Date.now() }
  flashTimer = setTimeout(() => (flash.value = null), 1500)
}
function unflash() {
  clearTimeout(flashTimer)
  flash.value = null
}
watch(() => batch.value?.step, unflash)
const editing = ref(null) // {key, before, fix}
const chipPicker = ref(null) // {kind}
const printFor = ref(null) // item ids for the print dialog
const manual = ref('')
const checking = ref(false)
const labels = reactive({ busy: false, message: '', error: '' })

const screen = computed(() => batch.value?.step || 'setup')
const stats = computed(() => (batch.value ? B.summary(batch.value, props.wf, { admin: admin.value }) : null))
const mine = computed(() => !saved.value || saved.value.user_id === null || saved.value.user_id === store.me?.id)
const editingRow = computed(() => (editing.value && batch.value ? batch.value.rows.find((r) => r.key === editing.value.key) || null : null))
const rowByKey = (k) => batch.value?.rows.find((r) => r.key === k) || null
const rowByOp = (id) => batch.value?.rows.find((r) => r.op?.id === id) || null
const hasValue = (v) => v !== null && v !== undefined && String(v).trim() !== ''

/** The type the scan rules are tried for (null = every enabled rule); ReceiveRunner's burst joiner asks. */
const typeId = () => (batch.value ? batch.value.current.type_id : draft.type_id) ?? null

// ---- saving on this device -----------------------------------------------------------------------------------------
let saveTimer = null
let saving = Promise.resolve()
function saveNow() {
  clearTimeout(saveTimer)
  saveTimer = null
  const b = batch.value
  if (!b) return saving
  const data = B.toStored(b)
  saving = saving.then(() => kvSet(key, data)).catch(() => {})
  return saving
}
function saveSoon() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(saveNow, 300)
}
function forget() {
  clearTimeout(saveTimer)
  saveTimer = null
  saving = saving.then(() => kvSet(key, null)).catch(() => {})
  return saving
}
const onHide = () => document.visibilityState === 'hidden' && saveTimer && saveNow()

// ---- what this device knows (lib/receive/batch.js env) ---------------------------------------------------------
function envNow() {
  const b = batch.value
  return {
    wf: props.wf,
    rules: store.scanRules,
    online: net.online,
    local: (raw) => localLookup(raw),
    localMany: (codes) => localLookupMany(codes).results,
    reserved: (raw) => isReserved(raw),
    queued: queuedIdentities(queue.items),
    ownOps: new Set((b?.rows || []).filter((r) => r.op).map((r) => r.op.id)),
  }
}

// ---- start, resume, discard --------------------------------------------------------------------------------------
async function initDraft() {
  const units = B.unitTypes(props.wf)
  const remembered = Number(readLocal(B.typeKey(props.wf.id)))
  Object.assign(draft, B.contextOf({
    type_id: units.find((t) => t.id === remembered)?.id ?? (units.length === 1 ? units[0].id : null),
    prompts: B.defaultsFor(batchPrompts.value),
  }))
  const locId = o.value.location.mode === 'fixed' ? o.value.location.location_id : o.value.location.mode === 'ask' ? route.query.location_id : null
  if (locId) {
    try {
      const l = await get(`/api/locations/${locId}`)
      draft.location = { id: l.id, name: l.name, path: l.full_path || l.name, code: l.code }
    } catch {
      if (o.value.location.mode === 'fixed') draft.location = { id: Number(locId), name: 'Fixed location', path: 'Fixed location' }
    }
  }
}

onMounted(async () => {
  document.addEventListener('visibilitychange', onHide)
  document.addEventListener('visibilitychange', onVisible)
  persistent.value = await storageIsPersistent()
  await initDraft()
  const b = B.restoreBatch(await kvGet(key).catch(() => null))
  if (b) saved.value = b
})
onBeforeUnmount(() => {
  if (saveTimer) saveNow()
  document.removeEventListener('visibilitychange', onHide)
  document.removeEventListener('visibilitychange', onVisible)
  clearTimeout(checkTimer)
  clearTimeout(flashTimer)
  stopFollowing()
  releaseLock()
  widen(false)
})

function start() {
  const missing = B.missingRequired(batchPrompts.value, draft.prompts)
  if (missing.length) {
    feedback.warn()
    toast(`Fill in: ${missing.join(', ')}`, 'err')
    return false
  }
  if (draft.type_id) writeLocal(B.typeKey(props.wf.id), String(draft.type_id))
  for (const t of draft.type_id ? [find.type(draft.type_id)] : B.unitTypes(props.wf)) if (t) rememberInputs(t.id, draft.input)
  batch.value = B.newBatch({ wf: props.wf, user: store.me, current: draft })
  setupMsg.value = null
  banner.value = null
  saveNow()
  return true
}

async function resume() {
  const b = saved.value
  saved.value = null
  batch.value = b
  if (b.step === 'saving' || b.step === 'done') return resumeOps()
  if (b.step === 'review') runChecks({ all: true })
  else scheduleCheck()
}

async function discardSaved() {
  const b = saved.value
  if (!b) return
  const confirmed = b.rows.some((r) => r.op)
  const n = b.rows.length
  const ok = await confirmDialog(confirmed ? 'Clear the list? Created items stay in QuickIMS.' : `Discard ${n} scanned ${n === 1 ? 'device' : 'devices'}? Nothing has been created yet.`, '', {
    confirmText: confirmed ? 'Clear' : 'Discard', danger: !confirmed,
  })
  if (!ok) return
  saved.value = null
  await forget()
}

// ---- scans ------------------------------------------------------------------------------------------------------
/** Every scan of the Receive page in quick mode (ReceiveRunner.onScanned delegates here). */
function handleScan(value, source = 'manual') {
  if (editing.value && sheet.value) return sheet.value.handleScan(value, source)
  const text = prepareScan(value).text
  if (!text) return
  if (chipPicker.value && intoFocused(document.querySelector('[data-testid="quick-picker"]'), text)) return feedback.read(source)
  const s = screen.value
  if (s === 'setup') return setupScan(value, source)
  if (s === 'scan') return scanOne(value, source)
  if (s === 'review') return reviewScan(value, source)
  feedback.warn()
  toast('This batch is confirmed – start a new batch to scan more devices', 'warn')
}

/** A scan while a text input of `box` has the focus goes into that input (COM scans too). -> true when it did */
function intoFocused(box, text) {
  const el = document.activeElement
  if (!el || !box?.contains(el)) return false
  const textLike = (el.tagName === 'INPUT' && ['text', 'search', 'url', 'email', ''].includes(el.type)) || el.tagName === 'TEXTAREA'
  if (!textLike || el.readOnly || el.disabled) return false
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}

function say(tone, text) {
  setupMsg.value = { tone, text }
}
/** Q1: a scan on the setup screen (design F2 "Setup scan routing"). */
function setupScan(value, source) {
  if (saved.value) {
    feedback.warn()
    return toast('Continue or discard the unfinished batch first', 'warn')
  }
  const text = prepareScan(value).text
  // 1. a text input of this card has the focus
  if (intoFocused(setupRef.value?.$el, text)) return feedback.read(source)
  // 2.-4. a location, a product barcode, a tracking number - judged as the scanning screen judges them
  const cls = B.classifyScan(B.newBatch({ wf: props.wf, current: draft }), value, envNow())
  switch (cls.kind) {
    case 'location':
      draft.location = { ...cls.location }
      say('blue', `Location: ${cls.location.path || cls.location.name}`)
      return feedback.ok()
    case 'location-unused':
      say('gray', `Location: ${cls.location.path || cls.location.name} – this workflow does not ask for one`)
      return feedback.warn()
    case 'type':
      draft.type_id = cls.type.id
      say('blue', `Type: ${cls.type.name}`)
      return feedback.ok()
    case 'qty-type':
      say('gray', `${cls.type.name} is counted by quantity – use One by one`)
      return feedback.warn()
    case 'type-other':
      say('gray', `${cls.type.name} is not received in this workflow`)
      return feedback.warn()
    case 'parcel':
      draft.prompts = { ...draft.prompts, [cls.prompt]: cls.tracking.number }
      say('blue', `Parcel: ${cls.tracking.carrier}`)
      return feedback.ok()
    case 'tracking-unused':
      say('gray', 'Tracking number – this workflow does not store it')
      return feedback.warn()
    case 'reserved':
      say('amber', 'Pre-printed QuickIMS label – use One by one to pair it')
      return feedback.warn()
    case 'item-label':
      say('red', `This is the QuickIMS label of ${cls.item.name} (${cls.item.code})`)
      return feedback.error()
    default:
      break
  }
  // 5. a required code question that is still empty
  const q = batchPrompts.value.find((p) => p.type === 'code' && p.required && !hasValue(draft.prompts[p.key]))
  if (q) {
    draft.prompts = { ...draft.prompts, [q.key]: text }
    say('blue', `${q.label}: ${text}`)
    return feedback.ok()
  }
  // 6. anything else starts the batch, as its first scan
  const missing = B.missingRequired(batchPrompts.value, draft.prompts)
  if (missing.length) {
    say('amber', `Fill in: ${missing.join(', ')}`)
    return feedback.warn()
  }
  if (!start()) return
  toast('Started scanning')
  scanOne(value, source)
}

function play(sound, source) {
  if (sound === 'double') doubleScan('receive', source, 'warn')
  else if (sound && typeof feedback[sound] === 'function') feedback[sound](source)
}
function scrollToRow(rowKey, attr = 'data-row') {
  nextTick(() => document.querySelector(`[${attr}="${rowKey}"]`)?.scrollIntoView({ block: 'nearest' }))
}
function answer(out, source) {
  banner.value = { ...out, at: Date.now() }
  if (out.row) {
    flashRow(out.row)
    scrollToRow(out.row)
  }
  play(out.sound, source)
}

/** Q2: one scan into the batch. */
function scanOne(value, source) {
  const b = batch.value
  const env = envNow()
  const cls = B.classifyScan(b, value, env)
  if (cls.kind === 'split') {
    for (const line of cls.lines) scanOne(line, source)
    return
  }
  const out = B.applyScan(b, cls, { source, env })
  if (!out) return
  answer(out, source)
  if (out.changed) saveSoon()
  if (['new', 'add', 'fill'].includes(cls.kind)) scheduleCheck()
}

function onAction(action) {
  if (action.id === 'undo') return doUndo()
  if (action.id === 'as-device') {
    const b = batch.value
    if (action.undo) B.undo(b)
    const env = envNow()
    const out = B.applyScan(b, B.classifyScan(b, action.text, env, { asDevice: true }), { source: 'manual', env })
    if (out) answer(out, 'manual')
    saveSoon()
    scheduleCheck()
  }
}
function doUndo() {
  const label = B.undo(batch.value)
  if (!label) return
  banner.value = null
  toast(`Undone: ${label}`)
  saveSoon()
}

/** Q3: a scan in the review finds its device; an unknown one can be added. */
function reviewScan(value, source) {
  const b = batch.value
  const env = envNow()
  const cls = B.classifyScan(b, value, env)
  if (['double', 'add', 'conflict'].includes(cls.kind)) {
    flashRow(cls.row)
    scrollToRow(cls.row, 'data-review-row')
    return feedback.ok()
  }
  feedback.warn()
  if (['new', 'fill', 'split'].includes(cls.kind)) {
    const text = prepareScan(value).text
    return toast(`${B.short(text, 24)} is not in this batch`, 'warn', { action: { label: 'Add to batch', run: () => addFromReview(value, source) }, duration: 9000 })
  }
  if (cls.kind === 'ambiguous') return toast(`Matches ${cls.numbers.map((n) => `#${n}`).join(' and ')}`, 'warn')
  toast('Not a device of this batch', 'warn')
}
function addFromReview(value, source) {
  const b = batch.value
  if (!b || b.step !== 'review') return
  const env = envNow()
  const cls = B.classifyScan(b, value, env)
  if (cls.kind === 'split') return cls.lines.forEach((l) => addFromReview(l, source))
  const out = B.applyScan(b, cls, { source, env })
  if (!out) return
  toast(out.text, out.tone === 'red' ? 'err' : out.tone === 'amber' ? 'warn' : 'ok')
  if (out.row) {
    flashRow(out.row)
    scrollToRow(out.row, 'data-review-row')
  }
  saveSoon()
  scheduleCheck()
}

// ---- the server check (POST /api/lookup/batch, debounced) ----------------------------------------------------------
let checkTimer = null
function scheduleCheck() {
  clearTimeout(checkTimer)
  checkTimer = setTimeout(() => runChecks(), 150)
}
async function runChecks({ all = false } = {}) {
  const b = batch.value
  if (!b) return
  const { codes, rows } = B.checksToRun(b, props.wf, { all })
  if (!rows.length) return
  if (!net.online) {
    if (!all) B.markUnchecked(b, rows)
    return
  }
  const asked = new Map(rows.map((k) => [k, JSON.stringify(rowByKey(k)?.values)]))
  checking.value = true
  let res = null
  try {
    res = codes.length ? await lookupMany(codes) : { results: {}, offline: false }
  } catch {
    res = null
  } finally {
    checking.value = false
  }
  if (b !== batch.value) return
  if (!res || res.offline) {
    if (!all) B.markUnchecked(b, rows)
    return
  }
  // rows whose values changed while the answer was on its way are asked again
  const same = rows.filter((k) => rowByKey(k) && JSON.stringify(rowByKey(k).values) === asked.get(k))
  const events = B.applyChecks(b, res.results, { rows: same, wf: props.wf, all })
  for (const e of events) {
    if (b.step === 'scan') {
      banner.value = { ...e, action: null, at: Date.now() }
      if (e.row) flashRow(e.row)
    } else toast(e.text, e.tone === 'red' ? 'err' : 'warn')
    play(e.sound, '')
  }
  saveSoon()
  if (same.length < rows.length) scheduleCheck()
}
const checkText = computed(() => {
  const b = batch.value
  if (!net.online) return 'Not checked – offline'
  return b?.checked_at ? `Checked with QuickIMS ${B.clock(b.checked_at)}` : 'Not checked yet'
})

// ---- the scanning screen's context chips --------------------------------------------------------------------------
const CHIP_KEYS = { type: 'type_id', category: 'category_id', status: 'status_id', location: 'location' }
const chipValue = computed(() => {
  const c = batch.value?.current
  const k = chipPicker.value?.kind
  if (!c || !k) return null
  if (k === 'tracking') return c.prompts?.[B.trackingPrompt(props.wf)?.key] || ''
  if (k === 'input') return c.input
  return c[CHIP_KEYS[k]] ?? null
})
const chipTypeIds = computed(() => (batch.value?.current.type_id ? [batch.value.current.type_id] : B.unitTypes(props.wf).map((t) => t.id)))
function applyChip({ value, all }) {
  const kind = chipPicker.value?.kind
  chipPicker.value = null
  const b = batch.value
  if (!b || !kind) return
  const LABEL = { type: 'Type', category: 'Category', status: 'Status', location: 'Location', input: 'Prefix' }
  if (kind === 'tracking') B.setParcel(b, props.wf, value, { all })
  else if (kind === 'input') B.changeContext(b, 'input', value, { all, label: LABEL[kind] })
  else B.changeContext(b, CHIP_KEYS[kind], value, { all, label: `${LABEL[kind]}${all ? ' for all' : ''}` })
  saveSoon()
  toast(all ? `Changed for all ${b.rows.length} ${b.rows.length === 1 ? 'device' : 'devices'}` : 'Changed for the next devices')
}

// ---- review changes -----------------------------------------------------------------------------------------------
function recheck(rows) {
  const env = envNow()
  const kinds = B.extraKinds(batch.value, props.wf)
  for (const r of rows) {
    const found = B.localCheck(r.values, kinds, env)
    if (found.exists) Object.assign(r, { check: 'exists', exists: found.exists })
    else if (found.queued) Object.assign(r, { check: 'queued', exists: null })
    else Object.assign(r, { check: net.online ? 'pending' : 'unchecked', exists: null })
  }
  scheduleCheck()
}
function onSet({ keys, key: k, value, label }) {
  if (B.setRows(batch.value, keys, k, value, { label })) saveSoon()
}
function onSetValue({ keys, ref, value }) {
  if (!B.setRowsValue(batch.value, keys, ref, value)) return
  recheck(keys.map(rowByKey).filter(Boolean))
  saveSoon()
}
function onRemove(keys) {
  const label = B.removeRows(batch.value, keys)
  if (!label) return
  toast(`Removed ${keys.length === 1 ? 'one device' : `${keys.length} devices`}`, '', { action: { label: 'Undo', run: doUndo } })
  saveSoon()
}
function openRow(rowKey, { fix = false } = {}) {
  const row = rowByKey(rowKey)
  if (row) editing.value = { key: rowKey, before: B.snapshotRow(row), fix }
}
function closeRow() {
  const e = editing.value
  editing.value = null
  const row = e && rowByKey(e.key)
  if (!row) return
  if (B.noteEdit(batch.value, e.key, e.before)) {
    if (JSON.stringify(row.values) !== JSON.stringify(e.before.values)) recheck([row])
    saveSoon()
  }
}
function removeEditing() {
  const e = editing.value
  editing.value = null
  if (e) onRemove([e.key])
}
function toReview() {
  batch.value.step = 'review'
  saveSoon()
  runChecks({ all: true })
}
function toScan() {
  batch.value.step = 'scan'
  banner.value = null
  saveSoon()
}

// ---- confirm: one receive operation per device ---------------------------------------------------------------------
async function confirm() {
  const b = batch.value
  if (!b || stats.value.blocked) return
  const rows = B.rowsToCreate(b, props.wf, { admin: admin.value })
  if (!rows.length) return
  const at = new Date().toISOString()
  for (const r of rows) r.op = { id: uuid(), status: 'new', error: null, item: null, at } // op ids are saved first
  b.step = 'saving'
  await saveNow()
  await send(rows, { tap: true })
}
async function send(rows, { tap = false } = {}) {
  const b = batch.value
  const entries = rows.map((r) => ({ id: r.op.id, type: 'receive', payload: B.rowPayload(r, props.wf, { admin: admin.value }), label: B.opLabel(r), performed_at: r.op.at || undefined }))
  startFollowing()
  await submitOps(entries, {
    onStored: (id) => {
      const r = rowByOp(id)
      if (r?.op.status === 'new') {
        r.op.status = 'queued'
        saveNow()
      }
    },
    onResult: (outcome) => {
      const r = rowByOp(outcome.opId)
      if (r && B.applyOutcome(r, outcome)) saveNow()
    },
  })
  if (b !== batch.value) return
  b.step = 'done'
  await saveNow()
  const sum = B.outcomes(b)
  if (sum.failed.length) feedback.error()
  else if (sum.waiting.length) feedback.warn()
  else feedback.ok()
  await printNew({ tap })
}

// ---- labels -------------------------------------------------------------------------------------------------------
const appliedIds = () => (batch.value?.rows || []).filter((r) => r.op?.status === 'applied' && r.op.item && !r.skip).map((r) => r.op.item.id)
const labelState = computed(() => {
  const b = batch.value
  const printed = new Set([...(b?.printed || []), ...(b?.print_skipped || []).map((x) => x.id)])
  const unprinted = appliedIds().filter((id) => !printed.has(id)).length
  const waiting = (b?.rows || []).filter((r) => r.op && ['new', 'queued'].includes(r.op.status) && !r.skip).length
  return { ...labels, mode: o.value.print?.mode || 'none', unprinted: labels.busy ? 0 : unprinted, waiting: o.value.print?.mode === 'none' ? 0 : waiting }
})
/**
 * The labels of the devices created and not printed yet (design F2 Q4 "Labels"): print mode Automatically with a printer
 * that prints by itself (online) prints them in scan order; Ask, or Automatically without such a printer, opens the print
 * dialog after Confirm (tap); No offers a button. button: that button ("Print N labels"); all: "Print labels again".
 */
async function printNew({ tap = false, all = false, button = false } = {}) {
  const b = batch.value
  if (!b || labels.busy) return
  const mode = o.value.print?.mode || 'none'
  const printed = new Set(b.printed)
  const ids = appliedIds().filter((id) => all || !printed.has(id))
  if (!ids.length) return
  if (mode === 'none' && !all && !button) return
  const printer = devicePrinter()
  const direct = printsDirectly(printer) && net.online
  if (direct && (mode === 'auto' || all || button)) {
    labels.busy = true
    labels.error = ''
    let out
    try {
      out = await printInChunks({ printer, ids, template_id: o.value.print?.template_id || null, copies: o.value.print?.copies || 1 })
    } finally {
      labels.busy = false
    }
    if (b !== batch.value) return
    b.printed = [...new Set([...b.printed, ...out.printed])]
    const known = new Set(b.print_skipped.map((s) => s.id))
    b.print_skipped = [...b.print_skipped.filter((s) => !out.printed.includes(s.id)), ...out.skipped.filter((s) => !known.has(s.id))]
    if (out.labels) {
      labels.message = `Printed ${out.labels} ${out.labels === 1 ? 'label' : 'labels'} on ${printer.name}`
      toast(labels.message, 'ok')
    }
    if (out.error) {
      labels.error = errorText(out.error)
      toastPrintError(out.error, 'Labels not printed')
    }
    saveNow()
  } else if (tap || all || button) {
    // Ask, or no printer that prints by itself (none, or a PDF printer): the print dialog with these labels
    printFor.value = ids
  }
}
function onPrinted() {
  const b = batch.value
  if (b && printFor.value) {
    b.printed = [...new Set([...b.printed, ...printFor.value])]
    saveNow()
  }
}
function onPrint(which) {
  if (which === 'all') return printNew({ all: true })
  printNew({ button: true })
}

// ---- after Confirm: follow the operations still waiting; resume after a reload ------------------------------------------
let follow = null
function startFollowing() {
  stopFollowing()
  follow = setInterval(updateFromQueue, 1500)
}
function stopFollowing() {
  clearInterval(follow)
  follow = null
}
function updateFromQueue() {
  const b = batch.value
  if (!b || !['saving', 'done'].includes(b.step)) return
  let changed = false
  let applied = false
  for (const r of b.rows) {
    if (!r.op || r.op.status !== 'queued') continue
    const s = opState(r.op.id)
    if (!s || s.status === 'pending') continue
    changed = B.applyOutcome(r, s.status === 'applied' ? { status: 'applied', result: s.result } : s) || changed
    applied ||= r.op.status === 'applied'
  }
  if (changed) saveNow()
  if (applied && o.value.print?.mode === 'auto' && b.step === 'done') printNew()
}
watch(() => queue.recent.length + queue.items.length, updateFromQueue)

async function resumeOps() {
  const b = batch.value
  const discarded = await discardedIds()
  const plan = B.resumePlan(b, { queue: new Map(queue.items.map((op) => [op.id, op])), state: opState, discarded })
  if (plan.changed) await saveNow()
  startFollowing()
  if (plan.follow.length && net.online) flush() // ops still in the queue: send them now, not at the next retry
  if (plan.resend.length) {
    b.step = 'saving'
    await send(plan.resend.map(rowByKey).filter(Boolean))
  } else if (b.step === 'saving') {
    b.step = 'done'
    saveNow()
  }
}
async function skipRow(rowKey) {
  const r = rowByKey(rowKey)
  if (!r) return
  if (r.op?.status === 'error') await discardOp(r.op.id) // nothing is left waiting under Sync for it
  r.skip = true
  saveNow()
}
async function sendFixed() {
  const e = editing.value
  editing.value = null
  const r = e && rowByKey(e.key)
  if (!r) return
  if (r.op) await discardOp(r.op.id)
  r.op = { id: uuid(), status: 'new', error: null, item: null, at: new Date().toISOString() }
  await saveNow()
  batch.value.step = 'saving'
  await send([r], { tap: true })
}
async function sendAgain(rowKey) {
  const r = rowByKey(rowKey)
  if (!r?.op) return
  r.op.status = 'new'
  await saveNow()
  batch.value.step = 'saving'
  await send([r], { tap: true })
}
async function done() {
  batch.value = null
  await forget()
  router.push('/workflows')
}
async function newBatch() {
  const c = batch.value.current
  Object.assign(draft, B.contextOf({ type_id: c.type_id, category_id: c.category_id, status_id: c.status_id, location: c.location, fields: c.fields, input: {}, prompts: B.defaultsFor(batchPrompts.value) }))
  batch.value = null
  stopFollowing()
  Object.assign(labels, { busy: false, message: '', error: '' })
  await forget()
}

// ---- names in the lists (previewed as the server renders them) -------------------------------------------------------
const names = new Map()
function nameOf(row) {
  if (hasValue(row.name)) return { name: String(row.name).trim(), auto: false }
  const t = find.type(row.type_id)
  if (!t || !String(t.name_template || '').trim()) return { name: '', auto: false }
  const sig = JSON.stringify([row.type_id, row.category_id, row.status_id, row.location, row.values, row.input, row.fields, row.prompts, t.name_template])
  const hit = names.get(row.key)
  if (hit?.sig === sig) return hit.out
  const p = B.rowPayload(row, props.wf, { admin: admin.value })
  const fields = B.rowFields(row)
  const preview = previewName({
    typeId: row.type_id, categoryId: row.category_id, statusId: p.status_id, input: row.input,
    location: row.location ? { name: row.location.name || '', path: row.location.path || '', code: row.location.code || '' } : null,
    attributes: p.attributes, identifiers: formIdentifiers(p.identifiers, p.attributes, fields),
  })
  const out = { name: preview.name, auto: true }
  names.set(row.key, { sig, out })
  return out
}

// ---- the screen stays on while scanning and reviewing; the page is wider on desktops --------------------------------
let lock = null
async function requestLock() {
  if (lock || document.visibilityState !== 'visible') return
  try {
    lock = await navigator.wakeLock?.request('screen')
    lock?.addEventListener?.('release', () => (lock = null))
  } catch {
    lock = null // not allowed here (e.g. inside the Nextcloud frame): ignored
  }
}
function releaseLock() {
  lock?.release?.().catch?.(() => {})
  lock = null
}
const onVisible = () => document.visibilityState === 'visible' && ['scan', 'review'].includes(screen.value) && requestLock()
function widen(on) {
  root.value?.closest?.('.page')?.classList.toggle('quick-wide', on)
}
watch(screen, (s) => {
  if (s === 'scan' || s === 'review') requestLock()
  else releaseLock()
  nextTick(() => widen(s !== 'setup'))
}, { flush: 'post' })
// The screen the user sees: saving and done are both the results (QuickResults), so sending a fixed row or a discarded
// operation again (done → saving → done) stays where the user is in the list.
const view = computed(() => (screen.value === 'saving' || screen.value === 'done' ? 'results' : screen.value))
// Every other screen opens at its top, as a page does: not at the scroll position of the screen before it (after a
// long scanning list, the review would open among its cards, with its title, counts and Check again out of sight).
watch(view, (v, old) => {
  if (v !== old) window.scrollTo(0, 0)
}, { flush: 'post' })

defineExpose({ handleScan, typeId })
</script>

<template>
  <div ref="root" class="quick-receive" :data-screen="screen">
    <QuickSetup
      v-if="screen === 'setup'"
      ref="setupRef"
      :wf="wf"
      :draft="draft"
      :saved="saved"
      :mine="mine"
      :persistent="persistent"
      :message="setupMsg"
      @start="start"
      @continue="resume"
      @discard="discardSaved"
    >
      <template #mode><slot name="mode" /></template>
    </QuickSetup>
    <QuickScan
      v-else-if="screen === 'scan'"
      v-model:manual="manual"
      :batch="batch"
      :wf="wf"
      :banner="banner"
      :flash="flash"
      :stats="stats"
      :name-of="nameOf"
      @undo="doUndo"
      @review="toReview"
      @chip="chipPicker = { kind: $event }"
      @row="openRow"
      @action="onAction"
      @scan="(v, s) => emit('scan', v, s)"
    />
    <QuickReview
      v-else-if="screen === 'review'"
      :batch="batch"
      :wf="wf"
      :admin="admin"
      :stats="stats"
      :name-of="nameOf"
      :check-text="checkText"
      :checking="checking"
      :flash="flash"
      @back="toScan"
      @confirm="confirm"
      @edit="openRow"
      @set="onSet"
      @set-value="onSetValue"
      @remove="onRemove"
      @check="runChecks({ all: true })"
      @undo="doUndo"
    />
    <QuickResults
      v-else
      :batch="batch"
      :wf="wf"
      :admin="admin"
      :labels="labelState"
      @print="onPrint"
      @print-alone="printFor = [$event]"
      @new-batch="newBatch"
      @done="done"
      @fix="openRow($event, { fix: true })"
      @skip="skipRow"
      @send-again="sendAgain"
    />

    <QuickRowSheet
      v-if="editingRow"
      ref="sheet"
      :row="editingRow"
      :batch="batch"
      :wf="wf"
      :admin="admin"
      :fix="!!editing?.fix"
      @close="closeRow"
      @remove="removeEditing"
      @send="sendFixed"
    />
    <QuickPicker
      v-if="chipPicker && batch"
      :kind="chipPicker.kind"
      :model-value="chipValue"
      :wf="wf"
      :type-id="batch.current.type_id"
      :type-ids="chipTypeIds"
      :count="batch.rows.length"
      :allow-later="true"
      @apply="applyChip"
      @close="chipPicker = null"
    />
    <PrintDialog v-if="printFor" :targets="printFor.map((id) => ({ type: 'item', id }))" :title="printFor.length === 1 ? 'Print label' : `Print ${printFor.length} labels`"
      :default-template="o.print?.template_id ?? null" :default-copies="o.print?.copies || 1" @printed="onPrinted" @close="printFor = null" />
  </div>
</template>

<style scoped>
.quick-receive { min-width: 0; }
/* Q2-Q4 use the width of a desktop: the scanning screen has two columns, the review a table */
@media (min-width: 960px) {
  :global(.page.narrow.quick-wide) { max-width: 1100px; }
}
/* Quick scan's sheets scroll as a whole, with their buttons kept in view at the bottom (a sheet's body must not shrink
   below its content: it would spill under the buttons) */
:global(:is([data-testid='quick-row-sheet'], [data-testid='quick-picker'], [data-testid='quick-set-field']) .ps-body) { flex-shrink: 0; }
:global(:is([data-testid='quick-row-sheet'], [data-testid='quick-picker'], [data-testid='quick-set-field']) .ps-foot) {
  position: sticky; z-index: 1; background: var(--bg-elev); border-top: 1px solid var(--border);
}
:global(:is([data-testid='quick-row-sheet'], [data-testid='quick-picker'], [data-testid='quick-set-field']).ps-sheet .ps-foot) {
  bottom: calc(-0.9rem - env(safe-area-inset-bottom));
  margin: 0.8rem -1rem calc(-0.9rem - env(safe-area-inset-bottom)); padding: 0.6rem 1rem calc(0.9rem + env(safe-area-inset-bottom));
}
:global(:is([data-testid='quick-row-sheet'], [data-testid='quick-picker'], [data-testid='quick-set-field']).ps-pop .ps-foot) {
  bottom: -0.75rem; margin: 0.8rem -0.75rem -0.75rem; padding: 0.6rem 0.75rem 0.75rem;
}
</style>
