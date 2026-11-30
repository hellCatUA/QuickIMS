// The field catalog: what names, label elements and scan rules can read or write, by source and
// field (design §3.1). A field reference is stored as a dotted path that is also the template
// token's path (`category.short`, `f.site`, `ident.serial`); the picker shows labels, never paths.
// Pure module (relative imports): runs in Node with the store filled by hand.
import { find, itemFields, store } from '../store.js'
import { refsOf, render } from './template.js'
import { fieldSample, SAMPLE_MAC, SAMPLE_SERIAL } from './values.js'

const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/
const WRITABLE_RE = /^(f\.[a-z][a-z0-9_]{0,63}|ident\.[a-z][a-z0-9_]{0,31}|ignore)$/
// Field types that can take a scanned value (a scan rule writes text).
const SCANNABLE_TYPES = ['text', 'textarea', 'code', 'url', 'email', 'number', 'integer', 'date']

/** Built-in identifier kinds, in the order the Codes source lists them. */
export const KIND_LABELS = Object.freeze({
  serial: 'Serial number',
  mac: 'MAC address',
  mpn: 'Part number',
  gtin: 'Product barcode (EAN/UPC)',
  asset: 'Asset tag',
  imei: 'IMEI',
  tracking: 'Tracking number',
  other: 'Other code',
})

/** Kinds that identify one device: duplicates and double scans are judged on these (and on fields
 * marked unique). Never part numbers, product barcodes or tracking numbers. Mirrors
 * backend/app/services/identifiers.py IDENTITY_KINDS. */
export const IDENTITY_KINDS = Object.freeze(['serial', 'mac', 'imei', 'asset'])

/** GS1 application identifiers offered by the rule editor, in this order: [{ai, label}]. */
export const GS1_LABELS = Object.freeze([
  { ai: '21', label: 'Serial number' },
  { ai: '01', label: 'GTIN' },
  { ai: '240', label: 'Additional product ID (part number)' },
  { ai: '241', label: 'Customer part number' },
  { ai: '10', label: 'Batch or lot' },
  { ai: '11', label: 'Production date' },
  { ai: '17', label: 'Expiration date' },
  { ai: '250', label: 'Secondary serial number' },
  { ai: '8004', label: 'GIAI (asset)' },
].map((x) => Object.freeze(x)))

function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v)
    Object.freeze(o)
  }
  return o
}

/** Sample data: the contexts of "Sample data" previews (without date and org, which
 * sampleContext() adds) - the same values as the server's sample_context() - and a sample value
 * per identifier kind. */
export const SAMPLES = deepFreeze({
  item: {
    code: '7K3M9QX', qr: '7K3M9QX', name: 'Ubiquiti U6-Lite access point', quantity: 1, unit: 'pcs',
    assignee: '', notes: '', item: { created: '' },
    type: { _: 'Access point', name: 'Access point' },
    category: { _: 'Network / Wi-Fi', name: 'Wi-Fi', path: 'Network / Wi-Fi', short: 'AP' },
    status: { _: 'Received', name: 'Received' },
    location: { _: 'Shelf A-3', name: 'Shelf A-3', path: 'Main warehouse / Rack A / Shelf A-3', code: 'L-4KD2QH' },
    location_path: 'Main warehouse / Rack A / Shelf A-3', location_code: 'L-4KD2QH',
    f: { serial: 'SN123456789', model: 'U6-Lite' },
    ident: { serial: 'SN123456789' },
    ident_new: { serial: 'SN123456789' },
    input: {},
  },
  location: {
    code: 'L-4KD2QH', qr: 'L-4KD2QH', name: 'Shelf A-3', type: { _: 'Shelf', name: 'Shelf' },
    path: 'Main warehouse / Rack A', full_path: 'Main warehouse / Rack A / Shelf A-3', parent: 'Rack A', f: {},
  },
  blank: { code: '7K3M9QX', qr: '7K3M9QX', name: '', f: {}, ident: {}, ident_new: {} },
  kinds: {
    serial: SAMPLE_SERIAL, mac: SAMPLE_MAC, mpn: 'U6-LITE-US', gtin: '00817882021345', asset: 'A-1001',
    imei: '356938035643809', tracking: '1Z999AA10123456784', other: 'X-123',
  },
  input: 'LOT7',
})

// ---- field definitions from the store ---------------------------------------------------------
function union(groups) {
  const byKey = new Map()
  for (const group of groups) for (const f of group || []) if (f && f.key && !byKey.has(f.key)) byKey.set(f.key, f)
  return [...byKey.values()]
}

const isCodeField = (f) => !!f.lookup && KIND_RE.test(f.key)
const allTypeFields = () => union(store.itemTypes.map((t) => t.fields))
const allCategoryFields = () => union(store.categories.map((c) => c.fields))
const allLocationFields = () => union(store.locationTypes.map((t) => t.fields))

function workflowAnswers() {
  const out = []
  for (const w of store.workflows || []) {
    for (const p of w.options?.prompts || []) {
      if (p.target === 'attribute' && FIELD_KEY_RE.test(p.key || '') && !out.some((x) => x.key === p.key)) {
        out.push({ key: p.key, label: p.label || p.key, type: p.type || 'text', default: p.default })
      }
    }
  }
  return out
}

/** Field definitions in reach, each with its group: [{f, group}]. */
function fieldDefs({ typeId, categoryId, use }) {
  const out = []
  const add = (list, group) => {
    for (const f of list) if (!out.some((x) => x.f.key === f.key)) out.push({ f, group })
  }
  if (typeId != null && find.type(typeId)) {
    const own = new Set((find.type(typeId).fields || []).map((f) => f.key))
    const eff = itemFields(typeId, categoryId)
    add(eff.filter((f) => own.has(f.key)), 'This type')
    add(eff.filter((f) => !own.has(f.key)), 'Categories')
  } else {
    add(allTypeFields(), 'Item types')
    add(allCategoryFields(), 'Categories')
  }
  if (use === 'label') add(workflowAnswers(), 'Workflow answers')
  return out
}

function askedInputs(typeId) {
  const t = typeId != null ? find.type(typeId) : null
  const types = t ? [t] : store.itemTypes
  const out = []
  for (const type of types) {
    const labels = new Map((type?.naming?.inputs || []).map((i) => [i.key, i.label]))
    const keys = [...labels.keys()]
    for (const p of refsOf(type?.name_template || '')) {
      const key = p.startsWith('input.') ? p.slice('input.'.length) : ''
      if (KIND_RE.test(key) && !keys.includes(key)) keys.push(key)
    }
    for (const key of keys) if (!out.some((x) => x.key === key)) out.push({ key, label: labels.get(key) || key })
  }
  return out
}

const sampleOf = (path, ctx) => render('{{' + path + '}}', ctx)

function itemSampleCtx() {
  return { ...SAMPLES.item, item: { created: today() }, date: today(), org: store.config?.org_name || '' }
}

function today() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---- sources ----------------------------------------------------------------------------------
const ITEM_FIELDS = [
  ['name', 'Name', ['label']],
  ['code', 'QuickIMS code', ['label', 'name']],
  ['quantity', 'Quantity', ['label', 'name']],
  ['unit', 'Unit', ['label', 'name']],
  ['notes', 'Notes', ['label', 'name']],
  ['assignee', 'Handed to', ['label', 'name']],
  ['item.created', 'Date added', ['label', 'name']],
]
const SIMPLE_SOURCES = [
  { id: 'type', label: 'Type', icon: 'shape', fields: [['type.name', 'Type']] },
  { id: 'category', label: 'Category', icon: 'folder', fields: [['category.name', 'Category'], ['category.path', 'Category path'], ['category.short', 'Category short name']] },
  { id: 'status', label: 'Status', icon: 'flag', fields: [['status.name', 'Status']] },
  { id: 'location', label: 'Location', icon: 'map-marker', fields: [['location.name', 'Location'], ['location.path', 'Location path'], ['location.code', 'Location code']] },
]
const SOURCE = {
  item: { id: 'item', label: 'Item', icon: 'cube-outline' },
  fields: { id: 'fields', label: 'Fields', icon: 'form-textbox' },
  codes: { id: 'codes', label: 'Codes', icon: 'barcode' },
  other: { id: 'other', label: 'Other', icon: 'calendar' },
  input: { id: 'input', label: 'Asked when scanning', icon: 'barcode-scan' },
  ignore: { id: 'ignore', label: 'Ignore', icon: 'close-circle' },
  locationItself: { id: 'location', label: 'Location', icon: 'map-marker' },
  locationFields: { id: 'location_fields', label: 'Location fields', icon: 'form-textbox' },
  label: { id: 'label', label: 'Label', icon: 'label-outline' },
}
const LOCATION_FIELDS = [
  ['name', 'Name'], ['code', 'QuickIMS code'], ['type.name', 'Location type'], ['path', 'Parent path'],
  ['full_path', 'Full path'], ['parent', 'Parent'],
]
const OTHER = [['date', "Today's date"], ['org', 'Organization name']]

/** Codes in reach: lookup fields by their label, then the built-in kinds not already listed. */
function codeEntries(defs) {
  const out = []
  for (const { f } of defs) if (isCodeField(f)) out.push({ kind: f.key, label: f.label || f.key, sample: fieldSample(f) })
  for (const [kind, label] of Object.entries(KIND_LABELS)) {
    if (!out.some((x) => x.kind === kind)) out.push({ kind, label, sample: SAMPLES.kinds[kind] })
  }
  return out
}

/**
 * The sources and fields the picker offers:
 * [{id, label, icon, fields: [{path, label, sample, group?}]}] (empty sources are left out).
 * target: item | location | blank; use: label | name | write (write = scan rules; it ends with
 * the source "Ignore" - leave it out where Ignore is not allowed).
 */
export function sourcesFor({ target = 'item', use = 'label', typeId = null, categoryId = null } = {}) {
  const out = []
  const push = (src, fields) => {
    if (fields.length) out.push({ ...src, fields })
  }
  if (target === 'location') {
    const ctx = { ...SAMPLES.location, date: today(), org: store.config?.org_name || '' }
    push(SOURCE.locationItself, LOCATION_FIELDS.map(([path, label]) => ({ path, label, sample: sampleOf(path, ctx) })))
    push(SOURCE.locationFields, allLocationFields().filter((f) => FIELD_KEY_RE.test(f.key)).map((f) => ({ path: `f.${f.key}`, label: f.label || f.key, sample: fieldSample(f) })))
    push(SOURCE.other, OTHER.map(([path, label]) => ({ path, label, sample: sampleOf(path, ctx) })))
    return out
  }
  if (target === 'blank') {
    const ctx = { ...SAMPLES.blank, date: today(), org: store.config?.org_name || '' }
    push(SOURCE.label, [{ path: 'code', label: 'QuickIMS code', sample: SAMPLES.blank.code }])
    push(SOURCE.other, OTHER.map(([path, label]) => ({ path, label, sample: sampleOf(path, ctx) })))
    return out
  }
  const ctx = itemSampleCtx()
  const defs = fieldDefs({ typeId, categoryId, use })
  if (use !== 'write') {
    push(SOURCE.item, ITEM_FIELDS.filter(([, , uses]) => uses.includes(use)).map(([path, label]) => ({
      path, label, sample: path === 'code' && use === 'name' ? '•••••••' : sampleOf(path, ctx),
    })))
  }
  const plain = defs.filter(({ f }) => FIELD_KEY_RE.test(f.key) && !isCodeField(f))
    .filter(({ f }) => use !== 'write' || SCANNABLE_TYPES.includes(f.type || 'text'))
  push(SOURCE.fields, plain.map(({ f, group }) => ({ path: `f.${f.key}`, label: f.label || f.key, sample: fieldSample(f), group })))
  push(SOURCE.codes, codeEntries(defs).map(({ kind, label, sample }) => ({ path: `ident.${kind}`, label, sample })))
  if (use === 'write') {
    push(SOURCE.ignore, [{ path: 'ignore', label: 'Ignore (do not store)', sample: '' }])
    return out
  }
  for (const src of SIMPLE_SOURCES) {
    push({ id: src.id, label: src.label, icon: src.icon }, src.fields.map(([path, label]) => ({ path, label, sample: sampleOf(path, ctx) })))
  }
  push(SOURCE.other, OTHER.filter(([path]) => use === 'label' || path === 'date').map(([path, label]) => ({ path, label, sample: sampleOf(path, ctx) })))
  if (use === 'name') {
    push(SOURCE.input, askedInputs(typeId).map(({ key, label }) => ({ path: `input.${key}`, label, sample: SAMPLES.input })))
  }
  return out
}

function fieldLabel(key, { target, typeId }) {
  const lists = target === 'location'
    ? [allLocationFields()]
    : [typeId != null ? itemFields(typeId, null) : [], allTypeFields(), allCategoryFields(), workflowAnswers()]
  for (const list of lists) {
    const f = list.find((x) => x.key === key)
    if (f) return f.label || key
  }
  return null
}

const described = (src, label, extra = {}) => ({ source: src.label, label, icon: src.icon, id: src.id, ...extra })

/**
 * How a path is shown: {source, label, icon, id} (id = the source id), or null for a path the
 * catalog does not know (the composer shows it as a "custom" chip). Legacy flat names ({{type}},
 * {{category}}, {{location_path}} ...) are described like their v2 paths. An f.<key> that no
 * definition has is {source: 'Fields', label: key, unknown: true}.
 */
export function describe(path, { target = 'item', typeId = null } = {}) {
  const p = String(path || '')
  if (p === 'date') return described(SOURCE.other, "Today's date")
  if (p === 'org') return described(SOURCE.other, 'Organization name')
  if (target === 'blank') {
    return p === 'code' || p === 'qr' ? described(SOURCE.label, 'QuickIMS code') : null
  }
  if (target === 'location') {
    const hit = LOCATION_FIELDS.find(([x]) => x === p) || (p === 'type' || p === 'type._' ? ['type', 'Location type'] : null) || (p === 'qr' ? ['qr', 'QuickIMS code'] : null)
    if (hit) return described(SOURCE.locationItself, hit[1])
    if (p.startsWith('f.') && FIELD_KEY_RE.test(p.slice(2))) {
      const label = fieldLabel(p.slice(2), { target, typeId })
      return described(SOURCE.locationFields, label || p.slice(2), label ? {} : { unknown: true })
    }
    return null
  }
  if (p === 'qr') return described(SOURCE.item, 'QuickIMS code')
  const item = ITEM_FIELDS.find(([x]) => x === p)
  if (item) return described(SOURCE.item, item[1])
  const LEGACY = { type: 'type.name', category: 'category.path', status: 'status.name', location: 'location.name', location_path: 'location.path', location_code: 'location.code' }
  const bare = p.endsWith('._') ? p.slice(0, -2) : p
  const v2 = LEGACY[bare] || bare
  for (const src of SIMPLE_SOURCES) {
    const hit = src.fields.find(([x]) => x === v2)
    if (hit) return described(src, hit[1])
  }
  if (p === 'ignore') return described(SOURCE.ignore, 'Ignore (do not store)')
  const [head, ...rest] = p.split('.')
  const key = rest.join('.')
  if (head === 'f' && FIELD_KEY_RE.test(key)) {
    const label = fieldLabel(key, { target, typeId })
    return described(SOURCE.fields, label || key, label ? {} : { unknown: true })
  }
  if ((head === 'ident' || head === 'ident_new') && KIND_RE.test(key)) {
    const label = fieldLabel(key, { target, typeId }) || KIND_LABELS[key] || key
    return described(SOURCE.codes, head === 'ident_new' ? `${label} (newest)` : label)
  }
  if (head === 'input' && KIND_RE.test(key)) {
    const hit = askedInputs(typeId).find((x) => x.key === key)
    return described(SOURCE.input, hit?.label || key)
  }
  return null
}

/** A reference a scan rule (or Quick scan) can write: f.<key>, ident.<kind> or ignore. */
export function isWritable(path) {
  return WRITABLE_RE.test(String(path || ''))
}
