<script setup>
// Administration -> Label templates: the list (duplicate · edit · delete) and the label editor (design F4). The editor
// shows the label on a canvas over the server's image of it (POST /api/labels/layout, which also checks every element:
// text cut off or shrunk, QR codes too small, bars 1 dot wide, outside the label), with drag, resize, snap, guides and
// undo/redo; an inspector for the selected element; chips that select elements; buttons that add fields and elements;
// a preview with sample data or with a real item (scan its QuickIMS label); the printer line (does it fit this device's
// printer?) and what uses the template. Closing with unsaved changes asks first.
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import ScanField from '@/components/ScanField.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import AddFieldDialog from '@/components/labels/AddFieldDialog.vue'
import ElementChips from '@/components/labels/ElementChips.vue'
import ElementInspector from '@/components/labels/ElementInspector.vue'
import LabelCanvas from '@/components/labels/LabelCanvas.vue'
import PresetTemplatesModal from '@/components/printer/PresetTemplatesModal.vue'
import { del, get, post, put } from '@/lib/api'
import { describe, SAMPLES, sourcesFor } from '@/lib/fields/catalog'
import { itemContext, locationContext, sampleContext, storeLookups } from '@/lib/fields/context'
import { refsOf } from '@/lib/fields/template'
import {
  changeKey, createHistory, duplicateElement, elementBox, elementName, isShrinkNote, newElement, outsideWarning, round3, sameBox,
  snapshotOf, SNAPS, stripElements,
} from '@/lib/labels/geom'
import { resolveOne } from '@/lib/lookup'
import { isEscpos, rollLayout } from '@/lib/printing'
import { onScan } from '@/lib/scanner/bus'
import { readLocalJSON, writeLocalJSON } from '@/lib/storage'
import { categoryPath, categoryShortName, devicePrinter, loadBootstrap, store } from '@/lib/store'
import { confirmDialog, feedback, toast, toastError } from '@/lib/ui'

const edit = ref(null)
const addPresets = ref(false)
const selected = ref(-1)
const layout = ref(null) // the last answer of /api/labels/layout
const layoutErr = ref('')
const layoutBusy = ref(false)
const dpiChoice = ref(203) // without an ESC/POS printer on this device: the preview resolution
const addingField = ref(false)
const askDiscard = ref(false)
const saving = ref(false)
const saveError = ref('')
const savedKey = ref('') // changeKey() at opening or at the last Save
const metaOpen = ref(false) // phones: the "Template" disclosure (name, for, default, size)
const canvas = ref(null)

// ---- per-device editor settings (localStorage qims.labels.editor) --------------------------------------------------------
const EDITOR_KEY = 'qims.labels.editor'
function readSnap() {
  const v = readLocalJSON(EDITOR_KEY, {})?.snap
  return SNAPS.includes(v) ? v : '0.5'
}
const snap = ref(readSnap())
function setSnap(v) {
  snap.value = v
  writeLocalJSON(EDITOR_KEY, { ...readLocalJSON(EDITOR_KEY, {}), snap: v })
}
const SNAP_LABELS = { 0.5: '0.5 mm', dot: '1 dot', off: 'Off' }

// ---- opening, the list ------------------------------------------------------------------------------------------------------
let nextId = 1
const withIds = (els) => (Array.isArray(els) ? els : []).map((e) => ({ ...JSON.parse(JSON.stringify(e)), _id: nextId++ }))

function newTemplate() {
  // sized for this device's printer: a 40 mm roll prints 32 mm, so a new template is 32 x 20 there; else 50 x 25
  const roll = rollLayout({ width_mm: 50, height_mm: 25 }, escposPrinter.value)
  const W = roll && roll.printableMm < 50 ? roll.printableMm : 50
  const H = W < 50 ? 20 : 25
  const qr = newElement('qr', { W, H })
  const text = { ...newElement('text', { W, H, elements: [qr] }), text: '{{name}}' }
  return { name: 'New template', target: 'item', width_mm: W, height_mm: H, elements: [qr, text], is_default: false }
}
function open(t) {
  const base = t ? JSON.parse(JSON.stringify(t)) : newTemplate()
  edit.value = { ...base, elements: withIds(base.elements) }
  selected.value = -1
  layout.value = null
  layoutErr.value = ''
  saveError.value = ''
  askDiscard.value = false
  addingField.value = false
  metaOpen.value = false
  clearPreview()
  history.reset(snapshotOf(edit.value))
  histTick.value++
  savedKey.value = changeKey(edit.value)
  firstLayout = true
  startScans()
}
function duplicate(t) {
  open({ ...JSON.parse(JSON.stringify(t)), id: undefined, name: `${t.name} (copy)`, is_default: false })
}
async function remove(t) {
  if (!(await confirmDialog(`Delete template ${t.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/label-templates/${t.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}

// ---- closing: unsaved changes ask first ----------------------------------------------------------------------------------
const changed = computed(() => !!edit.value && changeKey(edit.value) !== savedKey.value)
function requestClose() {
  if (!edit.value || askDiscard.value) return // the question is open: Modal's further close events are ignored
  if (changed.value) {
    askDiscard.value = true
    return
  }
  close()
}
function close() {
  askDiscard.value = false
  edit.value = null
  stopScans()
  clearTimeout(layoutTimer)
  clearTimeout(recordTimer)
  layoutSeq++
}
function onEditorEsc(e) {
  // Escape with an element selected deselects it (the canvas does the same when it has the focus)
  if (selected.value >= 0) {
    e.stopPropagation()
    selected.value = -1
  }
}

// ---- elements ----------------------------------------------------------------------------------------------------------
const W = computed(() => Number(edit.value?.width_mm) || 0)
const H = computed(() => Number(edit.value?.height_mm) || 0)
const kind = computed(() => (edit.value?.target === 'location' ? 'location' : edit.value?.target === 'blank' ? 'blank' : 'item'))
const els = computed(() => edit.value?.elements || [])
const describeFor = (path) => describe(path, { target: kind.value })
const names = computed(() => els.value.map((el) => elementName(el, describeFor)))
const current = computed(() => (selected.value >= 0 ? els.value[selected.value] || null : null))
/** The layout check's entry for element i while the image shows it where it is; until the next answer arrives the
 * client geometry says whether it leaves the label. */
function entryOf(i) {
  const el = els.value[i]
  if (!el) return null
  const entry = layout.value?.elements?.[i]
  const box = elementBox(el, W.value, H.value)
  if (entry && entry.type === el.type && entry.box && sameBox({ x: entry.box[0], y: entry.box[1], w: entry.box[2], h: entry.box[3] }, box)) return entry
  const outside = W.value && H.value ? outsideWarning(box, W.value, H.value) : ''
  return outside ? { warnings: [outside], error: null } : null
}
// A text that shrank to fit and prints whole (down to its "Shrink long text down to" size) is a note in the inspector,
// not a problem marked in red: a fresh preset previewed with Sample data shrinks its long sample name.
const warned = computed(() => els.value.map((_, i) => {
  const e = entryOf(i)
  return !!(e && (e.error || (e.warnings || []).some((w) => !isShrinkNote(e, w))))
}))

function setElement(i, el, { commit = true } = {}) {
  const old = edit.value.elements[i]
  if (!old) return
  edit.value.elements[i] = { ...el, _id: old._id }
  if (commit) commitHistory()
}
function updateCurrent(patch) {
  const i = selected.value
  if (i < 0 || !edit.value.elements[i]) return
  edit.value.elements[i] = { ...edit.value.elements[i], ...patch }
}
function insert(el) {
  edit.value.elements.push({ ...el, _id: nextId++ })
  selected.value = edit.value.elements.length - 1
  commitHistory()
}
function add(type) {
  const el = newElement(type, { W: W.value, H: H.value, elements: stripElements(els.value) })
  if (type === 'text' && kind.value === 'blank') el.text = '{{code}}'
  insert(el)
  if (type === 'text') {
    // its content ready to edit: the text box of the inspector, selected
    nextTick(() => {
      const box = document.querySelector('[data-testid=label-editor] .lt-inspector .tc-text')
      box?.focus({ preventScroll: false })
      box?.select?.()
    })
  }
}
function addField(el) {
  addingField.value = false
  insert(el)
}
function onChip(i, e) {
  selected.value = i
  // clicked (not chosen with the keyboard): the arrow keys move the element right away
  if (i >= 0 && e?.detail > 0) nextTick(() => canvas.value?.focus())
}
function removeAt(i) {
  if (!edit.value.elements[i]) return
  edit.value.elements.splice(i, 1)
  selected.value = -1
  commitHistory()
  nextTick(() => canvas.value?.focus())
}
function duplicateAt(i) {
  const el = edit.value.elements[i]
  if (!el) return
  edit.value.elements.splice(i + 1, 0, { ...duplicateElement(el, { W: W.value, H: H.value }), _id: nextId++ })
  selected.value = i + 1
  commitHistory()
}
function moveInList(i, d) {
  const list = edit.value.elements
  const j = i + d
  if (j < 0 || j >= list.length) return
  ;[list[i], list[j]] = [list[j], list[i]]
  selected.value = j
  commitHistory()
}

// ---- undo / redo (50 steps of {width_mm, height_mm, elements}) ------------------------------------------------------------
const history = createHistory()
const histTick = ref(0)
let recordTimer = null
let recordPending = false
watch(() => (edit.value ? snapshotOf(edit.value) : null), (snap) => {
  if (snap === null) return
  clearTimeout(recordTimer)
  recordPending = snap !== history.current
  // typing and repeated nudges settle into one step
  recordTimer = setTimeout(() => {
    recordPending = false
    if (history.record(snap)) histTick.value++
  }, 400)
})
function commitHistory() {
  clearTimeout(recordTimer)
  recordPending = false
  if (edit.value && history.record(snapshotOf(edit.value))) histTick.value++
}
const canUndo = computed(() => histTick.value >= 0 && !!edit.value && (history.canUndo || recordPending || (edit.value && snapshotOf(edit.value) !== history.current)))
const canRedo = computed(() => histTick.value >= 0 && history.canRedo)
function restore(snap) {
  if (snap === null) return
  const keep = current.value?._id
  const d = JSON.parse(snap)
  edit.value.width_mm = d.width_mm
  edit.value.height_mm = d.height_mm
  edit.value.elements = d.elements
  selected.value = keep === undefined ? -1 : d.elements.findIndex((e) => e._id === keep)
  histTick.value++
}
function undo() {
  commitHistory()
  restore(history.undo())
}
function redo() {
  commitHistory()
  restore(history.redo())
}

// ---- this device's printer: the printer line, the printable width guide, the resolution -------------------------------
const printer = computed(() => devicePrinter())
const escposPrinter = computed(() => (isEscpos(printer.value) ? printer.value : null))
const roll = computed(() => (edit.value && escposPrinter.value && W.value && H.value ? rollLayout({ width_mm: W.value, height_mm: H.value }, escposPrinter.value) : null))
const fmtMm = (v) => String(round3(v))
const printerLine = computed(() => {
  const p = escposPrinter.value
  const r = roll.value
  if (!p || !r) return null
  const head = `Printer: ${p.name} (this device) · ${p.dpi || 203} dpi`
  const mm = fmtMm(r.printableMm)
  if (r.fit === 'fits') return { ok: true, text: `${head} · Fits the ${mm} mm print width ✓` }
  if (r.fit === 'turned') return { ok: true, text: `${head} · Turned ${r.rotation}° to fit` }
  if (r.fit === 'upright') return { ok: true, text: `${head} · Prints upright (the printer's Rotate setting would make it too wide)` }
  if (r.sideways) return { ok: false, text: `Too wide for ${p.name} – its Rotate setting (${r.rotate}°) turns the label sideways: make it at most ${mm} mm tall, or set Rotate to 0°` }
  if ((p.options || {}).auto_rotate === false) return { ok: false, text: `Too wide for ${p.name} – make it at most ${mm} mm wide` }
  return { ok: false, text: `Too wide for ${p.name} – make it at most ${mm} mm wide, or at most ${mm} mm tall to be turned` }
})
const printableGuide = computed(() => (roll.value?.fit === 'too_wide' && !roll.value.sideways && W.value > roll.value.printableMm ? roll.value.printableMm : null))
const dpi = computed(() => escposPrinter.value?.dpi || dpiChoice.value)

// ---- what uses this template (from the bootstrap) ---------------------------------------------------------------------
const usedBy = computed(() => {
  const id = edit.value?.id
  if (!id) return []
  const out = []
  for (const s of store.statuses) if (s.label_template_id === id) out.push(`Status ${s.name}`)
  for (const c of store.categories) if (c.label_template_id === id) out.push(`Category ${c.name}`)
  for (const t of store.itemTypes) if (t.label_template_id === id) out.push(`Type ${t.name}`)
  for (const t of store.locationTypes) if (t.label_template_id === id) out.push(`Location type ${t.name}`)
  for (const w of store.workflows) if (w.options?.print?.template_id === id) out.push(`Workflow ${w.name}`)
  for (const p of store.printers) if (p.default_template_id === id) out.push(`Printer ${p.name} (default)`)
  return out
})

// ---- the preview: sample data, or a real item (location) ------------------------------------------------------------------
const previewWith = ref('sample') // sample | entity
const preview = ref(null) // {type, id, label, ctx} of the item or location the label is previewed with
const pickQ = ref('')
const pickResults = ref([])
const pickBusy = ref(false)
const pickErr = ref('')
const entityWord = computed(() => (kind.value === 'location' ? 'location' : 'item'))
function clearPreview() {
  preview.value = null
  previewWith.value = 'sample'
  pickQ.value = ''
  pickResults.value = []
  pickErr.value = ''
}
watch(kind, (k, before) => {
  if (k !== before && preview.value && preview.value.type !== (k === 'location' ? 'location' : 'item')) clearPreview()
})

/** "Sample data": a value for every field the template uses (code fields SN123456789, MAC fields 78:45:58:AA:BB:CC,
 * other fields their default, else their label), sent as the preview's `sample` (f, ident, ident_new). A template a
 * status or a category uses is previewed with that status or category (the RMA label with "RMA", not "Received"). */
const sampleValues = computed(() => {
  const used = new Set()
  for (const el of els.value) for (const s of [el.text, el.data]) if (typeof s === 'string') for (const r of refsOf(s)) used.add(r)
  const samples = new Map(sourcesFor({ target: kind.value, use: 'label' }).flatMap((s) => s.fields.map((f) => [f.path, f.sample])))
  const out = {}
  for (const path of used) {
    const [head, key, ...more] = path.split('.')
    if (!['f', 'ident', 'ident_new'].includes(head) || !key || more.length) continue
    let v = samples.get(path)
    if (v === undefined && head === 'ident_new') v = samples.get(`ident.${key}`)
    if (v === undefined && head !== 'f') v = SAMPLES.kinds[key]
    if (v === undefined || v === null || v === '') continue
    ;(out[head] ||= {})[key] = v
  }
  const id = edit.value?.id
  if (id && kind.value === 'item') {
    const st = store.statuses.find((s) => s.label_template_id === id)
    if (st) out.status = { _: st.name, name: st.name }
    const cat = store.categories.find((c) => c.label_template_id === id)
    if (cat) {
      const path = categoryPath(cat.id) || cat.name
      out.category = { _: path, name: cat.name, path, short: categoryShortName(cat.id) }
    }
  }
  return out
})
/** The context the browser previews with (the canvas while dragging, the content chips, the field picker). */
const previewCtx = computed(() => preview.value?.ctx || sampleContext(kind.value, { sample: sampleValues.value }))

async function previewEntity(type, id) {
  const org = store.config?.org_name || ''
  if (type === 'location') {
    const d = await get(`/api/locations/${id}`)
    const crumbs = d.breadcrumb || []
    const ctx = locationContext({
      id: d.id, code: d.code, name: d.name, typeId: d.type?.id ?? null, path: d.path, fullPath: d.full_path,
      parent: crumbs.length > 1 ? crumbs[crumbs.length - 2].name : '', attributes: d.attributes || {},
    }, storeLookups(), { org })
    preview.value = { type, id, label: `${d.name} ${d.code}`, ctx }
  } else {
    const d = await get(`/api/items/${id}`)
    const ctx = itemContext({
      id: d.id, code: d.code, name: d.name, quantity: d.quantity, unit: d.unit, assignee: d.assignee?.name || '', notes: d.notes || '',
      created: d.created_at, typeId: d.type?.id ?? null, categoryId: d.category?.id ?? null, statusId: d.status?.id ?? null,
      location: d.location ? { name: d.location.name, path: d.location.path, code: d.location.code } : null,
      attributes: d.attributes || {}, identifiers: (d.identifiers || []).map((x) => ({ kind: x.kind, value: x.value })),
    }, storeLookups(), { org })
    preview.value = { type, id, label: `${d.name} ${d.code}`, ctx }
  }
  previewWith.value = 'entity'
  pickQ.value = ''
  pickResults.value = []
  pickErr.value = ''
}
/** A scanned or typed code: the item (location) it names becomes the preview. */
async function previewByCode(code) {
  const value = String(code || '').trim()
  if (!value || !edit.value) return
  if (kind.value === 'blank') {
    feedback.warn()
    toast('Blank labels preview with sample data', 'warn')
    return
  }
  try {
    const r = await resolveOne(value, [entityWord.value])
    if (!r.hit) {
      feedback.warn()
      pickErr.value = r.error || `No ${entityWord.value} has the code ${value}`
      toast(pickErr.value, 'warn')
      return
    }
    await previewEntity(r.hit.entity_type, r.hit.id)
    feedback.ok()
  } catch (e) {
    feedback.error()
    pickErr.value = e.offline ? 'The preview needs a connection.' : e.message
  }
}
let pickTimer = null
let pickSeq = 0
watch(pickQ, (q) => {
  clearTimeout(pickTimer)
  pickErr.value = ''
  if (!String(q || '').trim()) {
    pickResults.value = []
    return
  }
  pickTimer = setTimeout(searchEntities, 250)
})
async function searchEntities() {
  const seq = ++pickSeq
  const q = pickQ.value.trim()
  if (!q) return
  pickBusy.value = true
  try {
    const list = kind.value === 'location'
      ? await get('/api/locations', { q, limit: 8 })
      : (await get('/api/items', { q, per_page: 8 })).items
    if (seq === pickSeq) pickResults.value = list || []
  } catch (e) {
    if (seq === pickSeq) pickErr.value = e.offline ? 'Searching needs a connection.' : e.message
  } finally {
    if (seq === pickSeq) pickBusy.value = false
  }
}
/** Enter in the search box: the only result, else the text as a code. */
function onPickEnter(v) {
  if (pickResults.value.length === 1) pickEntity(pickResults.value[0])
  else previewByCode(v)
}
async function pickEntity(x) {
  try {
    await previewEntity(entityWord.value, x.id)
  } catch (e) {
    pickErr.value = e.message
  }
}
function usePreviewWith(v) {
  previewWith.value = v
  if (v === 'sample') preview.value = null
}

// While the editor is open, a scan (the COM scanner, or a keyboard-mode scanner with no field focused) previews the
// label with the item (location) whose label was scanned - and never opens the scan page behind the editor.
let offScans = null
function startScans() {
  stopScans()
  offScans = onScan(({ value }) => previewByCode(value), { allowRepeat: true })
}
function stopScans() {
  offScans?.()
  offScans = null
}
onBeforeUnmount(() => {
  stopScans()
  clearTimeout(layoutTimer)
  clearTimeout(recordTimer)
  clearTimeout(pickTimer)
})

// ---- the layout check: the image and each element's box and warnings, 350 ms after a change --------------------------
let layoutTimer = null
let layoutSeq = 0
let firstLayout = true
const SIZE_ERROR = 'Label size must be between 5 and 300 mm wide, 5 and 600 mm high'
const layoutBody = computed(() => {
  const t = edit.value
  if (!t) return null
  if (!(W.value >= 5 && W.value <= 300 && H.value >= 5 && H.value <= 600)) return { error: SIZE_ERROR }
  const body = {
    template: { name: String(t.name || '').trim() || 'Template', target: t.target || 'item', width_mm: W.value, height_mm: H.value, elements: stripElements(t.elements), is_default: false },
    dpi: dpi.value,
  }
  if (preview.value) body.target = { type: preview.value.type, id: preview.value.id }
  else body.sample = sampleValues.value
  return body
})
watch(() => JSON.stringify(layoutBody.value), () => {
  clearTimeout(layoutTimer)
  const body = layoutBody.value
  if (!body) return
  if (body.error) {
    layoutErr.value = body.error
    return
  }
  layoutTimer = setTimeout(fetchLayout, firstLayout ? 0 : 350)
  firstLayout = false
})
async function fetchLayout() {
  const body = layoutBody.value
  if (!body || body.error) return
  const seq = ++layoutSeq
  layoutBusy.value = true
  try {
    const res = await post('/api/labels/layout', body)
    if (seq !== layoutSeq) return
    layout.value = res
    layoutErr.value = ''
  } catch (e) {
    if (seq === layoutSeq) layoutErr.value = e.offline ? 'The preview needs a connection to QuickIMS.' : e.message
  } finally {
    if (seq === layoutSeq) layoutBusy.value = false
  }
}

// ---- saving ------------------------------------------------------------------------------------------------------------
async function save() {
  if (!edit.value || saving.value) return
  commitHistory()
  saving.value = true
  saveError.value = ''
  try {
    const { id, name, target, width_mm, height_mm, is_default } = edit.value
    const body = { name, target, width_mm: Number(width_mm), height_mm: Number(height_mm), is_default: !!is_default, elements: stripElements(edit.value.elements) }
    if (id) await put(`/api/label-templates/${id}`, body)
    else edit.value.id = (await post('/api/label-templates', body)).id
    savedKey.value = changeKey(edit.value)
    await loadBootstrap()
    toast('Template saved', 'ok')
  } catch (e) {
    saveError.value = e.message
    toastError(e)
  } finally {
    saving.value = false
  }
}

</script>

<template>
  <div>
    <div class="row wrap mb"><p class="small muted grow mb0">Labels are drawn by QuickIMS (any language, any font) and sent to the printer as an image - sizes in millimeters.</p>
      <div class="btn-row"><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Template</button><button class="btn" type="button" data-testid="add-roll40-templates" @click="addPresets = true"><Icon name="paper-roll" size="sm" /> Add 40 mm roll templates</button></div></div>
    <PresetTemplatesModal v-if="addPresets" preset="roll40" @close="addPresets = false" />
    <div class="card flush">
      <div v-for="t in store.templates" :key="t.id" class="list-item">
        <Icon name="label-outline" class="muted" />
        <span class="grow"><span class="title">{{ t.name }}<span v-if="t.is_default" class="chip tiny info">default</span></span><span class="sub">{{ t.target }} · {{ t.width_mm }}×{{ t.height_mm }} mm · {{ t.elements.length }} elements</span></span>
        <button class="btn ghost small" type="button" title="Duplicate" @click="duplicate(t)"><Icon name="content-copy" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" title="Edit" @click="open(t)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" title="Delete" @click="remove(t)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>

    <Modal v-if="edit" wide :title="edit.id ? `Template: ${edit.name}` : 'New template'" @close="requestClose">
      <div class="lt" data-testid="label-editor" @keydown.esc="onEditorEsc">
        <!-- the template: name, for, default, size (a disclosure on phones) -->
        <button class="lt-meta-toggle" type="button" :aria-expanded="metaOpen" data-testid="label-meta-toggle" @click="metaOpen = !metaOpen">
          <Icon :name="metaOpen ? 'chevron-down' : 'chevron-right'" size="sm" />
          <span class="strong">Template</span>
          <span class="muted small truncate">{{ edit.name }} · {{ edit.width_mm }} × {{ edit.height_mm }} mm</span>
        </button>
        <div class="lt-meta" :class="{ open: metaOpen }">
          <div class="field lt-name"><label for="lt-name">Name</label><input id="lt-name" v-model="edit.name" maxlength="150" /></div>
          <div class="field lt-for"><label for="lt-for">For</label><select id="lt-for" v-model="edit.target"><option value="item">Items</option><option value="location">Locations</option><option value="blank">Pre-printed (blank) labels</option><option value="any">Anything</option></select></div>
          <div class="field lt-default"><label class="check"><input v-model="edit.is_default" type="checkbox" /> Default for this kind</label></div>
          <div class="field lt-size">
            <span class="label">Size (millimeters)</span>
            <div class="lt-size-row">
              <input v-model.number="edit.width_mm" type="number" min="5" max="300" step="0.5" inputmode="decimal" aria-label="Width (mm)" data-testid="label-width" />
              <span class="muted">×</span>
              <input v-model.number="edit.height_mm" type="number" min="5" max="600" step="0.5" inputmode="decimal" aria-label="Height (mm)" data-testid="label-height" />
              <span class="muted small">mm</span>
            </div>
          </div>
        </div>

        <div class="lt-body">
          <!-- the printer line, or the preview resolution -->
          <p v-if="printerLine" class="lt-printer lt-printer-area small" :class="{ bad: !printerLine.ok }" data-testid="label-printer-line">
            <Icon :name="printerLine.ok ? 'printer' : 'alert-outline'" size="sm" /> <span>{{ printerLine.text }}</span>
          </p>
          <div v-else class="row small lt-printer lt-printer-area"><span class="muted">Preview at</span>
            <div class="pill-toggle"><button v-for="d in [203, 300]" :key="d" type="button" :class="{ on: dpiChoice === d }" @click="dpiChoice = d">{{ d }} dpi</button></div>
          </div>

          <div class="lt-canvas">
            <LabelCanvas
              ref="canvas"
              :template="edit"
              :selected="selected"
              :layout="layout"
              :snap="snap"
              :dpi="dpi"
              :printable-mm="printableGuide"
              :context="previewCtx"
              :names="names"
              :warned="warned"
              @select="selected = $event"
              @change="(i, el, how) => setElement(i, el, { commit: !how?.settle })"
              @remove="removeAt"
              @duplicate="duplicateAt"
              @undo="undo"
              @redo="redo"
            />
            <p v-if="layoutErr" class="error small mb0" data-testid="label-layout-error">{{ layoutErr }}</p>
          </div>

          <div class="lt-tools">
            <div class="row wrap lt-tool-row">
              <span class="small muted">Snap</span>
              <div class="pill-toggle" role="radiogroup" aria-label="Snap">
                <button v-for="s in SNAPS" :key="s" type="button" role="radio" :aria-checked="snap === s" :class="{ on: snap === s }" :data-testid="`label-snap-${s}`" @click="setSnap(s)">{{ SNAP_LABELS[s] }}</button>
              </div>
              <span class="spacer"></span>
              <button class="btn small" type="button" :disabled="!canUndo" title="Undo (Ctrl+Z)" aria-label="Undo" data-testid="label-undo" @click="undo"><Icon name="undo" size="sm" /><span class="lt-btn-text"> Undo</span></button>
              <button class="btn small" type="button" :disabled="!canRedo" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" data-testid="label-redo" @click="redo"><Icon name="redo" size="sm" /><span class="lt-btn-text"> Redo</span></button>
            </div>
          </div>

          <div class="lt-chips">
            <ElementChips :elements="els" :names="names" :selected="selected" :warned="warned" label="Elements" @select="onChip" />
          </div>

          <div class="lt-add">
            <div class="btn-row">
              <span class="small muted">Add</span>
              <button class="btn small" type="button" data-testid="label-add-field" @click="addingField = true"><Icon name="plus" size="sm" /> Field</button>
              <button class="btn small" type="button" data-testid="label-add-text" @click="add('text')"><Icon name="plus" size="sm" /> Text</button>
              <button class="btn small" type="button" data-testid="label-add-qr" @click="add('qr')"><Icon name="plus" size="sm" /> QR code</button>
              <button class="btn small" type="button" data-testid="label-add-barcode" @click="add('code128')"><Icon name="plus" size="sm" /> Barcode</button>
              <button class="btn small" type="button" data-testid="label-add-line" @click="add('line')"><Icon name="plus" size="sm" /> Line</button>
              <button class="btn small" type="button" data-testid="label-add-box" @click="add('rect')"><Icon name="plus" size="sm" /> Box</button>
            </div>
          </div>

          <div class="lt-inspector">
            <ElementInspector
              v-if="current"
              :key="current._id"
              :element="current"
              :index="selected"
              :count="els.length"
              :name="names[selected]"
              :target="kind"
              :width="W"
              :height="H"
              :entry="entryOf(selected)"
              :context="previewCtx"
              @update="updateCurrent"
              @duplicate="duplicateAt(selected)"
              @forward="moveInList(selected, 1)"
              @back="moveInList(selected, -1)"
              @remove="removeAt(selected)"
            />
            <p v-else class="small muted lt-hint" data-testid="label-inspector-hint">
              Select an element on the label or in the list to change it. Drag it to move it; the handles resize it.
              With the label focused, the arrow keys move it (Shift: 2 mm), Delete removes it, Ctrl+D duplicates it.
            </p>
          </div>

          <div class="lt-preview">
            <div class="row wrap lt-tool-row">
              <span class="small muted">Preview with</span>
              <div class="pill-toggle">
                <button type="button" :class="{ on: previewWith === 'sample' }" data-testid="label-preview-sample" @click="usePreviewWith('sample')">Sample data</button>
                <button v-if="kind !== 'blank'" type="button" :class="{ on: previewWith === 'entity' }" data-testid="label-preview-entity" @click="usePreviewWith('entity')">{{ kind === 'location' ? 'Location…' : 'Item…' }}</button>
              </div>
              <span v-if="preview" class="chip info lt-preview-chip" data-testid="label-preview-chip">
                <span class="truncate">Preview: {{ preview.label }}</span>
                <button class="btn ghost icon-only small" type="button" title="Preview with sample data" @click="usePreviewWith('sample')"><Icon name="close" size="sm" /></button>
              </span>
            </div>
            <div v-if="previewWith === 'entity' && !preview" class="lt-pick">
              <ScanField
                v-model="pickQ"
                :placeholder="kind === 'location' ? 'Scan or type a location code' : 'Scan or type an item code'"
                code-mode
                data-testid="label-preview-scan"
                @scan="(v) => previewByCode(v)"
                @enter="onPickEnter"
              />
              <p v-if="pickErr" class="error small mb0">{{ pickErr }}</p>
              <div v-if="pickResults.length" class="lt-results" data-testid="label-preview-results">
                <button v-for="x in pickResults" :key="x.id" class="lt-result" type="button" @click="pickEntity(x)">
                  <span class="strong truncate">{{ x.name }}</span><span class="code-tag small">{{ x.code }}</span>
                </button>
              </div>
              <p v-else-if="pickBusy" class="muted small mb0">Searching…</p>
              <p v-else class="muted small mb0">Or scan its QuickIMS label now.</p>
            </div>
          </div>
        </div>

        <p class="small muted lt-used" data-testid="label-used-by">
          <template v-if="usedBy.length">Used by: {{ usedBy.join(' · ') }}</template>
          <template v-else>Used by: nothing yet</template>
        </p>
        <p v-if="saveError" class="error small mb0" data-testid="label-save-error">{{ saveError }}</p>
      </div>
      <template #footer>
        <button class="btn" type="button" @click="requestClose">Close</button>
        <button class="btn primary" type="button" :disabled="saving" data-testid="label-save" @click="save">Save</button>
      </template>
    </Modal>

    <AddFieldDialog
      v-if="edit && addingField"
      :target="kind"
      :context="previewCtx"
      :width="W"
      :height="H"
      :elements="stripElements(els)"
      @add="addField"
      @close="addingField = false"
    />

    <PopSheet v-if="edit && askDiscard" title="Discard changes to this template?" :width="380" testid="label-discard" @close="askDiscard = false">
      <p class="small muted mb0">The changes since you opened it (or last saved it) are lost.</p>
      <template #foot>
        <span class="spacer"></span>
        <button class="btn danger" type="button" data-testid="label-discard-yes" @click="close">Discard</button>
        <button class="btn primary" type="button" data-autofocus data-testid="label-keep-editing" @click="askDiscard = false">Keep editing</button>
      </template>
    </PopSheet>
  </div>
</template>

<style scoped>
.lt { min-width: 0; }
.lt-meta-toggle {
  display: flex; align-items: center; gap: 0.4rem; width: 100%; min-height: 44px; padding: 0.35rem 0.25rem; margin-bottom: 0.4rem;
  border: 0; border-bottom: 1px solid var(--border); background: transparent; color: var(--text); font: inherit; text-align: left; cursor: pointer;
}
.lt-meta { display: none; grid-template-columns: 1fr; gap: 0 0.75rem; }
.lt-meta.open { display: grid; }
.lt-size-row { display: flex; align-items: center; gap: 0.4rem; }
.lt-size-row input { width: 6.5rem; min-width: 0; }
.lt-default { justify-content: flex-end; }
.lt-default .check { min-height: 40px; }
.lt-printer { display: flex; align-items: flex-start; gap: 0.4rem; margin: 0 0 0.5rem; }
.lt-printer > span { min-width: 0; flex: 1; }
.lt-printer > .icon { margin-top: 0.05rem; }
div.lt-printer { align-items: center; }
div.lt-printer > span { flex: 0 0 auto; }
.lt-printer.bad { color: var(--danger); font-weight: 600; }
.lt-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.6rem; grid-template-areas: "canvas" "printer" "tools" "chips" "add" "insp" "preview"; }
.lt-printer-area { grid-area: printer; margin: 0; }
.lt-canvas { grid-area: canvas; min-width: 0; }
.lt-tools { grid-area: tools; }
.lt-chips { grid-area: chips; min-width: 0; }
.lt-add { grid-area: add; }
.lt-inspector { grid-area: insp; min-width: 0; border-top: 1px solid var(--border); padding-top: 0.6rem; }
.lt-preview { grid-area: preview; min-width: 0; }
.lt-tool-row { gap: 0.4rem; }
.lt-hint { margin: 0; }
.lt-pick { margin-top: 0.5rem; display: flex; flex-direction: column; gap: 0.4rem; max-width: 480px; }
.lt-results { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.lt-result {
  display: flex; align-items: center; gap: 0.5rem; justify-content: space-between; min-height: 44px; padding: 0.35rem 0.6rem;
  border: 0; border-bottom: 1px solid var(--border); background: var(--bg-elev); color: var(--text); font: inherit; text-align: left; cursor: pointer;
}
.lt-result:last-child { border-bottom: 0; }
.lt-result:hover { background: var(--bg-hover); }
.lt-preview-chip { max-width: 100%; min-width: 0; padding-right: 0.1rem; }
.lt-preview-chip .btn { min-height: 26px; min-width: 26px; padding: 0.1rem; }
.lt-used { margin: 0.75rem 0 0; overflow-wrap: anywhere; }
@media (max-width: 639px) {
  .lt-btn-text { display: none; }
  .lt-tools .btn.small { min-width: 40px; min-height: 36px; }
}
@media (min-width: 640px) {
  .lt-meta-toggle { display: none; }
  .lt-meta, .lt-meta.open { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1.3fr) auto auto; align-items: end; }
}
@media (min-width: 840px) {
  .lt-body {
    grid-template-columns: minmax(0, 1fr) 292px; column-gap: 1rem;
    grid-template-areas: "printer printer" "canvas insp" "tools insp" "chips insp" "add insp" "preview insp";
    grid-template-rows: auto auto auto auto auto 1fr;
  }
  .lt-inspector { border-top: 0; padding-top: 0; border-left: 1px solid var(--border); padding-left: 1rem; }
}
</style>

<style>
/* the editor's footer (Close, Save) stays in reach while the sheet scrolls */
.lt ~ .modal-foot {
  position: sticky; bottom: calc(-1rem - env(safe-area-inset-bottom)); z-index: 6; background: var(--bg-elev);
  margin: 0.75rem -1rem calc(-1rem - env(safe-area-inset-bottom)); padding: 0.6rem 1rem calc(0.6rem + env(safe-area-inset-bottom));
  border-top: 1px solid var(--border);
}
</style>
